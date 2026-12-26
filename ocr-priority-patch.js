(() => {
  "use strict";

  // A previous offline page may fetch a newer scanner while updating.
  const VALID_CODE = typeof STANDARD_CONTAINER_CODE === "undefined"
    ? /^[BCD378]\d{5}$/
    : STANDARD_CONTAINER_CODE;

  // Use complete photo reads, without guessing prefixes or consulting SiteLink.
  const ALLOWED_OCR_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  function readAgreement(reads) {
    const votes = new Map();
    let invalid = false;
    for (const {text, confidence} of reads) {
      const raw = text.toUpperCase().replace(/\s/g, "");
      if (!VALID_CODE.test(raw)) {
        // Do not discard extra symbols or force a partial read to fit.
        if ((raw.length > 6 && confidence >= 45) || (raw.length >= 5 && confidence >= 70)) invalid = true;
        continue;
      }
      const scores = votes.get(raw) || [];
      scores.push(confidence);
      votes.set(raw, scores);
    }
    const options = [...votes.keys()];
    const scores = votes.get(options[0]) || [];
    const enough = scores.filter(n => n >= 35).length >= 2 && Math.max(...scores) >= 70;
    return { options, invalid, code: !invalid && options.length === 1 && enough ? options[0] : "" };
  }

  async function checkShapes(dataUrl, orientation, code, samples) {
    if (!window.InventoryGlyphs) return null;
    const image = await loadImage(dataUrl);
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    try {
      canvas.getContext("2d", { willReadFrequently: true }).drawImage(image, 0, 0);
      return InventoryGlyphs.analyze(canvas, { code, orientation, samples });
    } finally {
      canvas.width = canvas.height = 0;
    }
  }

  // Count frames, not preprocessing passes. No majority vote can override
  // a competing complete read. Never splice together a number from parts.
  function combineFrames(frames) {
    const options = [...new Set(frames.flatMap(frame => frame.options))];
    const invalid = frames.some(frame => frame.invalid);
    const uncertain = new Set();
    const disputed = new Set();
    let clear = 0;
    for (const {code, shapes, note} of frames) {
      if (code && shapes?.features && !shapes.uncertain.length && !shapes.conflict.length && !note) clear++;
      for (const i of shapes?.uncertain || []) uncertain.add(i);
      for (const i of shapes?.conflict || []) disputed.add(i);
    }
    const agreed = frames.filter(frame => frame.shapes?.features && frame.code && frame.code === options[0]).length;
    const conflict = Boolean(options.length && (invalid || options.length > 1 || disputed.size));
    const supported = frames[0].code && frames[0].shapes?.features && agreed >= Math.min(2, frames.length);
    const code = supported && !conflict && !uncertain.size ? options[0] : "";
    let positions = "";
    if (!invalid && (supported || conflict)) {
      positions = [...options[0]].map((ch, i) =>
        disputed.has(i) || uncertain.has(i) || options.some(other => other[i] !== ch) ? "?" : ch).join("");
    }
    return {
      code, conflict, positions, uncertain: [...uncertain],
      frameCount: frames.length, agreed: code ? agreed : 0,
      high: Boolean(code && clear >= 2 && clear === frames.length),
      features: frames[0].shapes?.features || null
    };
  }

  const loadImage = dataUrl => new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Could not prepare OCR image."));
    image.src = dataUrl;
  });

  const canvasDataUrl = async (dataUrl, transform) => {
    const image = await loadImage(dataUrl);
    const canvas = document.createElement("canvas");
    const imageWidth = image.naturalWidth || image.width;
    const imageHeight = image.naturalHeight || image.height;
    const scale = Math.min(1, 1600 / Math.max(imageWidth, imageHeight));
    canvas.width = Math.max(1, Math.round(imageWidth * scale));
    canvas.height = Math.max(1, Math.round(imageHeight * scale));
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
    transform(imageData, canvas.width, canvas.height);
    context.putImageData(imageData, 0, 0);
    return canvas.toDataURL("image/jpeg", 0.94);
  };

  const grayscaleHistogram = imageData => {
    const histogram = new Uint32Array(256);
    const data = imageData.data;
    for (let index = 0; index < data.length; index += 4) {
      const gray = Math.round(data[index] * 0.299 + data[index + 1] * 0.587 + data[index + 2] * 0.114);
      histogram[gray] += 1;
    }
    return histogram;
  };

  const histogramPercentile = (histogram, fraction) => {
    const total = histogram.reduce((sum, value) => sum + value, 0);
    const target = total * fraction;
    let running = 0;
    for (let value = 0; value < histogram.length; value += 1) {
      running += histogram[value];
      if (running >= target) return value;
    }
    return 255;
  };

  const otsuThreshold = histogram => {
    const total = histogram.reduce((sum, value) => sum + value, 0);
    let totalIntensity = 0;
    for (let value = 0; value < 256; value += 1) totalIntensity += value * histogram[value];
    let backgroundWeight = 0;
    let backgroundIntensity = 0;
    let bestVariance = -1;
    let threshold = 128;
    for (let value = 0; value < 256; value += 1) {
      backgroundWeight += histogram[value];
      if (!backgroundWeight) continue;
      const foregroundWeight = total - backgroundWeight;
      if (!foregroundWeight) break;
      backgroundIntensity += value * histogram[value];
      const backgroundMean = backgroundIntensity / backgroundWeight;
      const foregroundMean = (totalIntensity - backgroundIntensity) / foregroundWeight;
      const variance = backgroundWeight * foregroundWeight * (backgroundMean - foregroundMean) ** 2;
      if (variance > bestVariance) {
        bestVariance = variance;
        threshold = value;
      }
    }
    return threshold;
  };

  const localAdaptiveVariant = dataUrl => canvasDataUrl(dataUrl, (imageData, width, height) => {
    const data = imageData.data;
    const grayValues = new Uint8Array(width * height);
    const integralWidth = width + 1;
    const integral = new Uint32Array(integralWidth * (height + 1));
    for (let y = 0; y < height; y += 1) {
      let rowTotal = 0;
      for (let x = 0; x < width; x += 1) {
        const pixel = y * width + x;
        const index = pixel * 4;
        const gray = Math.round(data[index] * 0.299 + data[index + 1] * 0.587 + data[index + 2] * 0.114);
        grayValues[pixel] = gray;
        rowTotal += gray;
        integral[(y + 1) * integralWidth + x + 1] = integral[y * integralWidth + x + 1] + rowTotal;
      }
    }
    const radius = Math.max(8, Math.round(Math.min(width, height) / 34));
    for (let y = 0; y < height; y += 1) {
      const top = Math.max(0, y - radius);
      const bottom = Math.min(height - 1, y + radius);
      for (let x = 0; x < width; x += 1) {
        const left = Math.max(0, x - radius);
        const right = Math.min(width - 1, x + radius);
        const area = (right - left + 1) * (bottom - top + 1);
        const sum = integral[(bottom + 1) * integralWidth + right + 1]
          - integral[top * integralWidth + right + 1]
          - integral[(bottom + 1) * integralWidth + left]
          + integral[top * integralWidth + left];
        const localMean = sum / area;
        const value = grayValues[y * width + x] < localMean - 9 ? 0 : 255;
        const index = (y * width + x) * 4;
        data[index] = data[index + 1] = data[index + 2] = value;
      }
    }
  });

  const enhancedVariants = async dataUrl => {
    const variants = [dataUrl];
    variants.push(await canvasDataUrl(dataUrl, (imageData, width, height) => {
      const data = imageData.data;
      const histogram = grayscaleHistogram(imageData);
      const low = histogramPercentile(histogram, 0.03);
      const high = Math.max(low + 24, histogramPercentile(histogram, 0.97));
      const grayValues = new Uint8ClampedArray(width * height);
      for (let pixel = 0, index = 0; index < data.length; index += 4, pixel += 1) {
        const gray = data[index] * 0.299 + data[index + 1] * 0.587 + data[index + 2] * 0.114;
        grayValues[pixel] = Math.max(0, Math.min(255, (gray - low) * 255 / (high - low)));
      }
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const pixel = y * width + x;
          const center = grayValues[pixel];
          let value = center;
          if (x > 0 && x < width - 1 && y > 0 && y < height - 1) {
            const neighbors = grayValues[pixel - 1] + grayValues[pixel + 1]
              + grayValues[pixel - width] + grayValues[pixel + width];
            value = Math.max(0, Math.min(255, center * 2.2 - neighbors * 0.3));
          }
          const index = pixel * 4;
          data[index] = data[index + 1] = data[index + 2] = value;
        }
      }
    }));

    variants.push(await canvasDataUrl(dataUrl, imageData => {
      const data = imageData.data;
      const threshold = otsuThreshold(grayscaleHistogram(imageData));
      for (let index = 0; index < data.length; index += 4) {
        const gray = data[index] * 0.299 + data[index + 1] * 0.587 + data[index + 2] * 0.114;
        const value = Math.round(gray) > threshold ? 255 : 0;
        data[index] = data[index + 1] = data[index + 2] = value;
      }
    }));

    variants.push(await localAdaptiveVariant(dataUrl));
    return variants;
  };

  const assessImageQuality = async dataUrl => {
    const image = await loadImage(dataUrl);
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 640 / Math.max(image.naturalWidth || image.width, image.naturalHeight || image.height));
    canvas.width = Math.max(1, Math.round((image.naturalWidth || image.width) * scale));
    canvas.height = Math.max(1, Math.round((image.naturalHeight || image.height) * scale));
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
    const histogram = grayscaleHistogram(imageData);
    const low = histogramPercentile(histogram, 0.01);
    const high = histogramPercentile(histogram, 0.99);
    const range = high - low;
    const pixels = imageData.data;
    const gray = new Uint8Array(canvas.width * canvas.height);
    let veryDark = 0;
    let veryBright = 0;
    for (let pixel = 0, index = 0; index < pixels.length; index += 4, pixel += 1) {
      const value = Math.round(pixels[index] * 0.299 + pixels[index + 1] * 0.587 + pixels[index + 2] * 0.114);
      gray[pixel] = value;
      if (value <= 16) veryDark += 1;
      if (value >= 248) veryBright += 1;
    }

    let strongEdges = 0;
    let gradientTotal = 0;
    let sampled = 0;
    const edgeThreshold = Math.max(18, range * 0.16);
    for (let y = 1; y < canvas.height - 1; y += 2) {
      for (let x = 1; x < canvas.width - 1; x += 2) {
        const pixel = y * canvas.width + x;
        const horizontal = Math.abs(gray[pixel + 1] - gray[pixel - 1]);
        const vertical = Math.abs(gray[pixel + canvas.width] - gray[pixel - canvas.width]);
        const gradient = horizontal + vertical;
        gradientTotal += gradient;
        sampled += 1;
        if (gradient >= edgeThreshold) strongEdges += 1;
      }
    }
    const edgeDensity = sampled ? strongEdges / sampled : 0;
    const averageGradient = sampled ? gradientTotal / sampled : 0;
    const darkRatio = veryDark / gray.length;
    const brightRatio = veryBright / gray.length;

    if ((darkRatio > 0.96 || high < 28) && edgeDensity < 0.003) {
      return {
        note: "",
        blockingMessage: "PHOTO IS TOO DARK TO READ SAFELY. RETAKE IT WITH MORE LIGHT. NOTHING WAS ENTERED."
      };
    }
    if ((brightRatio > 0.985 || low > 246) && edgeDensity < 0.003) {
      return {
        note: "",
        blockingMessage: "PHOTO IS WASHED OUT BY BRIGHT LIGHT OR GLARE. CHANGE THE ANGLE AND RETAKE IT. NOTHING WAS ENTERED."
      };
    }
    if ((range < 15 && edgeDensity < 0.003) || (edgeDensity < 0.0003 && averageGradient < 1.5)) {
      return {
        note: "",
        blockingMessage: "PHOTO QUALITY TOO LOW: NO CLEAR CHARACTER EDGES WERE FOUND. RETAKE THE PHOTO CLOSER AND HOLD THE PHONE STEADY. NOTHING WAS ENTERED."
      };
    }

    const warnings = [];
    if (range < 38) warnings.push("LOW CONTRAST");
    if (edgeDensity < 0.004 || averageGradient < 4) warnings.push("PHOTO MAY BE BLURRY OR TOO FAR AWAY");
    if (brightRatio > 0.84 && averageGradient < 2) warnings.push("POSSIBLE GLARE");
    if (darkRatio > 0.72) warnings.push("VERY DARK PHOTO");
    return {
      note: warnings.length ? warnings.join("; ") + " - VERIFY EACH CHARACTER CAREFULLY. " : "",
      blockingMessage: ""
    };
  };

  const autoTightCrop = async dataUrl => {
    const image = await loadImage(dataUrl);
    const source = document.createElement("canvas");
    source.width = image.naturalWidth || image.width;
    source.height = image.naturalHeight || image.height;
    const context = source.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0, source.width, source.height);
    const pixels = context.getImageData(0, 0, source.width, source.height).data;
    const step = Math.max(1, Math.floor(Math.min(source.width, source.height) / 350));
    let minX = source.width, minY = source.height, maxX = 0, maxY = 0, hits = 0;

    for (let y = step; y < source.height - step; y += step) {
      for (let x = step; x < source.width - step; x += step) {
        const index = (y * source.width + x) * 4;
        const gray = pixels[index] * 0.299 + pixels[index + 1] * 0.587 + pixels[index + 2] * 0.114;
        const rightIndex = (y * source.width + Math.min(source.width - 1, x + step)) * 4;
        const rightGray = pixels[rightIndex] * 0.299 + pixels[rightIndex + 1] * 0.587 + pixels[rightIndex + 2] * 0.114;
        if (Math.abs(gray - rightGray) > 55) {
          minX = Math.min(minX, x); maxX = Math.max(maxX, x);
          minY = Math.min(minY, y); maxY = Math.max(maxY, y); hits += 1;
        }
      }
    }

    if (hits < 18 || maxX <= minX || maxY <= minY) return dataUrl;
    const padX = Math.round((maxX - minX) * 0.12);
    const padY = Math.round((maxY - minY) * 0.3);
    minX = Math.max(0, minX - padX); maxX = Math.min(source.width, maxX + padX);
    minY = Math.max(0, minY - padY); maxY = Math.min(source.height, maxY + padY);
    const width = maxX - minX, height = maxY - minY;
    if (width < source.width * 0.2 || height < source.height * 0.08) return dataUrl;

    const output = document.createElement("canvas");
    output.width = width; output.height = height;
    output.getContext("2d").drawImage(source, minX, minY, width, height, 0, 0, width, height);
    return output.toDataURL("image/jpeg", 0.95);
  };

  const foregroundTightCrop = async dataUrl => {
    const image = await loadImage(dataUrl);
    const source = document.createElement("canvas");
    source.width = image.naturalWidth || image.width;
    source.height = image.naturalHeight || image.height;
    const context = source.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0, source.width, source.height);
    const pixels = context.getImageData(0, 0, source.width, source.height).data;
    const cornerPoints = [
      [2, 2],
      [source.width - 3, 2],
      [2, source.height - 3],
      [source.width - 3, source.height - 3]
    ];
    const background = cornerPoints.reduce((sum, [x, y]) => {
      const index = (Math.max(0, y) * source.width + Math.max(0, x)) * 4;
      return sum + pixels[index] * 0.299 + pixels[index + 1] * 0.587 + pixels[index + 2] * 0.114;
    }, 0) / cornerPoints.length;
    const step = Math.max(1, Math.floor(Math.min(source.width, source.height) / 500));
    let minX = source.width;
    let minY = source.height;
    let maxX = -1;
    let maxY = -1;
    let hits = 0;

    for (let y = 0; y < source.height; y += step) {
      for (let x = 0; x < source.width; x += step) {
        const index = (y * source.width + x) * 4;
        const gray = pixels[index] * 0.299 + pixels[index + 1] * 0.587 + pixels[index + 2] * 0.114;
        if (Math.abs(gray - background) < 48) continue;
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
        hits += 1;
      }
    }

    if (hits < 30 || maxX <= minX || maxY <= minY) return dataUrl;
    const contentWidth = maxX - minX + 1;
    const contentHeight = maxY - minY + 1;
    if (contentWidth < source.width * 0.08 || contentHeight < source.height * 0.08) return dataUrl;
    const sourcePadX = Math.round(contentWidth * 0.05);
    const sourcePadY = Math.round(contentHeight * 0.12);
    minX = Math.max(0, minX - sourcePadX);
    minY = Math.max(0, minY - sourcePadY);
    maxX = Math.min(source.width - 1, maxX + sourcePadX);
    maxY = Math.min(source.height - 1, maxY + sourcePadY);
    const cropWidth = maxX - minX + 1;
    const cropHeight = maxY - minY + 1;
    const marginX = Math.max(16, Math.round(cropWidth * 0.08));
    const marginY = Math.max(16, Math.round(cropHeight * 0.16));
    const output = document.createElement("canvas");
    output.width = cropWidth + marginX * 2;
    output.height = cropHeight + marginY * 2;
    const outputContext = output.getContext("2d", { alpha: false });
    const backgroundValue = Math.max(0, Math.min(255, Math.round(background)));
    outputContext.fillStyle = `rgb(${backgroundValue}, ${backgroundValue}, ${backgroundValue})`;
    outputContext.fillRect(0, 0, output.width, output.height);
    outputContext.drawImage(
      source,
      minX,
      minY,
      cropWidth,
      cropHeight,
      marginX,
      marginY,
      cropWidth,
      cropHeight
    );
    return output.toDataURL("image/jpeg", 0.96);
  };

  const compactVerticalGlyphSpacing = async dataUrl => {
    const image = await loadImage(dataUrl);
    const source = document.createElement("canvas");
    source.width = image.naturalWidth || image.width;
    source.height = image.naturalHeight || image.height;
    const context = source.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0, source.width, source.height);
    const pixels = context.getImageData(0, 0, source.width, source.height).data;
    const corners = [
      [2, 2],
      [source.width - 3, 2],
      [2, source.height - 3],
      [source.width - 3, source.height - 3]
    ];
    const background = corners.reduce((sum, [x, y]) => {
      const index = (Math.max(0, y) * source.width + Math.max(0, x)) * 4;
      return sum + pixels[index] * 0.299 + pixels[index + 1] * 0.587 + pixels[index + 2] * 0.114;
    }, 0) / corners.length;
    const isInk = (x, y) => {
      const index = (y * source.width + x) * 4;
      const gray = pixels[index] * 0.299 + pixels[index + 1] * 0.587 + pixels[index + 2] * 0.114;
      return Math.abs(gray - background) >= 48;
    };

    let minY = source.height;
    let maxY = -1;
    const activeColumns = new Array(source.width).fill(false);
    const minimumInkPerColumn = Math.max(2, Math.round(source.height * 0.015));
    for (let x = 0; x < source.width; x += 1) {
      let inkCount = 0;
      for (let y = 0; y < source.height; y += 1) {
        if (!isInk(x, y)) continue;
        inkCount += 1;
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
      activeColumns[x] = inkCount >= minimumInkPerColumn;
    }
    if (maxY <= minY) return dataUrl;

    const runs = [];
    let runStart = -1;
    for (let x = 0; x <= source.width; x += 1) {
      if (x < source.width && activeColumns[x]) {
        if (runStart < 0) runStart = x;
      } else if (runStart >= 0) {
        runs.push({ start: runStart, end: x - 1 });
        runStart = -1;
      }
    }
    if (runs.length !== 6) return dataUrl;

    const contentHeight = maxY - minY + 1;
    const glyphPad = Math.max(2, Math.round(contentHeight * 0.025));
    const gap = Math.max(8, Math.round(contentHeight * 0.14));
    const verticalPad = Math.max(10, Math.round(contentHeight * 0.12));
    const paddedRuns = runs.map(run => ({
      start: Math.max(0, run.start - glyphPad),
      end: Math.min(source.width - 1, run.end + glyphPad)
    }));
    const outputWidth = paddedRuns.reduce((sum, run) => sum + run.end - run.start + 1, 0)
      + gap * (paddedRuns.length - 1)
      + glyphPad * 2;
    const output = document.createElement("canvas");
    output.width = outputWidth;
    output.height = contentHeight + verticalPad * 2;
    const outputContext = output.getContext("2d", { alpha: false });
    const backgroundValue = Math.max(0, Math.min(255, Math.round(background)));
    outputContext.fillStyle = `rgb(${backgroundValue}, ${backgroundValue}, ${backgroundValue})`;
    outputContext.fillRect(0, 0, output.width, output.height);
    let drawX = glyphPad;
    paddedRuns.forEach(run => {
      const width = run.end - run.start + 1;
      outputContext.drawImage(
        source,
        run.start,
        minY,
        width,
        contentHeight,
        drawX,
        verticalPad,
        width,
        contentHeight
      );
      drawX += width + gap;
    });
    return output.toDataURL("image/jpeg", 0.96);
  };

  const recomposeStackedVerticalGlyphs = async dataUrl => {
    const image = await loadImage(dataUrl);
    const source = document.createElement("canvas");
    source.width = image.naturalWidth || image.width;
    source.height = image.naturalHeight || image.height;
    const context = source.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0, source.width, source.height);
    const pixels = context.getImageData(0, 0, source.width, source.height).data;
    const corners = [
      [2, 2],
      [source.width - 3, 2],
      [2, source.height - 3],
      [source.width - 3, source.height - 3]
    ];
    const background = corners.reduce((sum, [x, y]) => {
      const index = (Math.max(0, y) * source.width + Math.max(0, x)) * 4;
      return sum + pixels[index] * 0.299 + pixels[index + 1] * 0.587 + pixels[index + 2] * 0.114;
    }, 0) / corners.length;
    const isInk = (x, y) => {
      const index = (y * source.width + x) * 4;
      const gray = pixels[index] * 0.299 + pixels[index + 1] * 0.587 + pixels[index + 2] * 0.114;
      return Math.abs(gray - background) >= 48;
    };

    let minX = source.width;
    let maxX = -1;
    const activeRows = new Array(source.height).fill(false);
    const minimumInkPerRow = Math.max(2, Math.round(source.width * 0.015));
    for (let y = 0; y < source.height; y += 1) {
      let inkCount = 0;
      for (let x = 0; x < source.width; x += 1) {
        if (!isInk(x, y)) continue;
        inkCount += 1;
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
      }
      activeRows[y] = inkCount >= minimumInkPerRow;
    }
    if (maxX <= minX) return dataUrl;

    const runs = [];
    let runStart = -1;
    for (let y = 0; y <= source.height; y += 1) {
      if (y < source.height && activeRows[y]) {
        if (runStart < 0) runStart = y;
      } else if (runStart >= 0) {
        runs.push({ start: runStart, end: y - 1 });
        runStart = -1;
      }
    }
    if (runs.length !== 6) return dataUrl;

    const contentWidth = maxX - minX + 1;
    const horizontalPad = Math.max(8, Math.round(contentWidth * 0.10));
    const verticalPad = Math.max(8, Math.round(contentWidth * 0.10));
    const gap = Math.max(8, Math.round(contentWidth * 0.14));
    const glyphWidth = contentWidth + horizontalPad * 2;
    const maximumGlyphHeight = Math.max(...runs.map(run => run.end - run.start + 1));
    const output = document.createElement("canvas");
    output.width = glyphWidth * runs.length + gap * (runs.length - 1);
    output.height = maximumGlyphHeight + verticalPad * 2;
    const outputContext = output.getContext("2d", { alpha: false });
    const backgroundValue = Math.max(0, Math.min(255, Math.round(background)));
    outputContext.fillStyle = `rgb(${backgroundValue}, ${backgroundValue}, ${backgroundValue})`;
    outputContext.fillRect(0, 0, output.width, output.height);
    runs.forEach((run, index) => {
      const glyphHeight = run.end - run.start + 1;
      const drawX = index * (glyphWidth + gap) + horizontalPad;
      const drawY = verticalPad + Math.round((maximumGlyphHeight - glyphHeight) / 2);
      outputContext.drawImage(
        source,
        minX,
        run.start,
        contentWidth,
        glyphHeight,
        drawX,
        drawY,
        contentWidth,
        glyphHeight
      );
    });
    return output.toDataURL("image/jpeg", 0.96);
  };

  let activeScanId = 0;
  const cancelledScanError = () => {
    const error = new Error("OCR scan canceled.");
    error.name = "AbortError";
    return error;
  };
  const confirmActiveScan = scanId => {
    if (scanId !== activeScanId) throw cancelledScanError();
  };

  window.cancelContainerOcrScan = async function cancelContainerOcrScan(options = {}) {
    activeScanId += 1;
    const wasRunning = ocrScanRunning;
    ocrScanRunning = false;
    ocrProgressEnabled = false;
    updateOcrControls();
    if (!options.quiet && wasRunning) {
      setOcrStatus("OCR scan canceled. Take another photo or type manually.", "warning");
      setStatus("OCR scan canceled. Nothing was saved.", "warning");
    }
    if (wasRunning) await resetOcrWorker();
  };

  async function readFrame(data, orientation, scanId, deadline, label, samples) {
    const quality = await assessImageQuality(data);
    confirmActiveScan(scanId);
    if (quality.blockingMessage) return { options: [], note: quality.blockingMessage };

    const passes = [];
    const sideways = new Map();
    if (orientation === "vertical") {
      const focused = await foregroundTightCrop(data);
      const stacked = await recomposeStackedVerticalGlyphs(focused);
      if (stacked !== focused) passes.push(stacked, await localAdaptiveVariant(stacked));
      for (const degrees of [90, -90]) {
        confirmActiveScan(scanId);
        const rotated = await rotateImageDataUrl(data, degrees);
        const line = await compactVerticalGlyphSpacing(await foregroundTightCrop(rotated));
        const enhanced = await localAdaptiveVariant(line);
        sideways.set(line, rotated);
        sideways.set(enhanced, rotated);
        passes.push(line, enhanced);
      }
    } else {
      const tight = await autoTightCrop(data);
      passes.push(data, ...await enhancedVariants(tight));
    }
    confirmActiveScan(scanId);
    const worker = await withOcrTimeout(getOcrWorker(), 15000, "OCR startup timed out.");
    confirmActiveScan(scanId);
    await worker.setParameters({
      tessedit_char_whitelist: ALLOWED_OCR_CHARACTERS, tessedit_pageseg_mode: "7",
      preserve_interword_spaces: "0", classify_enable_learning: "0"
    });
    const reads = [];
    const images = [...new Set(passes)];
    for (const image of images) {
      confirmActiveScan(scanId);
      const remaining = deadline - Date.now();
      if (remaining < 1000) throw new Error("OCR timed out.");
      setOcrStatus(label + "Checking view " + (reads.length + 1) + " of " + images.length + "…", "info");
      const result = await withOcrTimeout(worker.recognize(image), Math.min(8500, remaining), "OCR timed out.");
      confirmActiveScan(scanId);
      reads.push({ text: String(result?.data?.text || ""), confidence: Number(result?.data?.confidence) || 0,
        rotated: sideways.get(image) });
    }
    const frame = readAgreement(reads);
    frame.note = quality.note;
    // Compare a sideways label in the direction it was actually read. Never
    // learn sideways features as if they were upright stacked characters.
    const rotated = frame.code && reads.find(read => read.rotated &&
      read.text.toUpperCase().replace(/\s/g, "") === frame.code)?.rotated;
    frame.shapes = await checkShapes(rotated || data, rotated ? "horizontal" : orientation, frame.code, samples);
    return frame;
  }

  scanContainerNumberFromImageData = async function scanContainerNumberFromImageDataAdvanced(originalImageData, others = []) {
    if (!originalImageData || ocrScanRunning || ocrSavingEntry || ocrPhotoRequest ||
        ocrCropState?.presetKey !== activeCloudPresetKey) return;
    if (requireUnlocked("scan a container number")) return;
    if (typeof showScanEvidence !== "function" || !window.Tesseract?.createWorker) return offerManualScanReview();

    const scanId = ++activeScanId;
    const orientation = ocrCropOrientation;
    ocrScanRunning = true;
    ocrProgressEnabled = true;
    updateOcrControls();
    resetOcrReview();
    setOcrStatus("Checking label…", "info");
    setStatus("Reading the photo. Nothing will save without confirmation.", "info");

    try {
      const crops = [originalImageData, ...others];
      const samples = typeof readGlyphSamples === "function" ? readGlyphSamples(activeCloudPresetKey) || [] : [];
      const frames = [];
      const deadline = Date.now() + 40000;
      for (const data of crops) {
        const label = crops.length > 1 ? "Frame " + (frames.length + 1) + " of " + crops.length + ". " : "";
        frames.push(await readFrame(data, orientation, scanId, deadline, label, samples));
        confirmActiveScan(scanId);
      }
      ocrProgressEnabled = false;
      showScanEvidence(combineFrames(frames), frames[0].note);
    } catch (error) {
      const wasCancelled = error && error.name === "AbortError";
      if (!wasCancelled && scanId === activeScanId) {
        await resetOcrWorker();
      }
      if (wasCancelled || scanId !== activeScanId) return;
      offerManualScanReview();
    } finally {
      if (scanId === activeScanId) {
        ocrScanRunning = false;
        ocrProgressEnabled = false;
        updateOcrControls();
        if (!ocrReviewPanel.hidden) document.getElementById("scanEvidence").scrollIntoView({ block: "nearest" });
      }
    }
  };
})();
