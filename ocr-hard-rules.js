(() => {
  "use strict";

  const FORBIDDEN_LETTERS = new Set("AEFGHIJKLMNOPQRSTUVWXYZ");
  const VALID_NUMERIC_STARTS = new Set(["3", "7", "8"]);
  const VALID_CONTAINER_CODE = typeof STANDARD_CONTAINER_CODE === "undefined"
    ? /^[BCD378]\d{5}$/
    : STANDARD_CONTAINER_CODE;

  const validationMessage = value => {
    const code = normalizeCode(value);
    if (!code) return "";

    const forbidden = [...code].find(character => FORBIDDEN_LETTERS.has(character));
    if (forbidden) return "Check " + forbidden + " in the photo. For a nonstandard number, use manual entry.";

    if (/^\d{6}$/.test(code) && !VALID_NUMERIC_STARTS.has(code[0])) {
      return "Standard numeric codes begin with 3, 7 or 8. For a nonstandard number, use manual entry.";
    }

    if (code.length === 6 && !VALID_CONTAINER_CODE.test(code)) {
      return "Start with B, C, D, 3, 7 or 8, followed by five digits.";
    }

    return "";
  };

  window.PACKRAT_OCR_HARD_RULES = Object.freeze({
    forbiddenLetters: Object.freeze([...FORBIDDEN_LETTERS]),
    validNumericStarts: Object.freeze([...VALID_NUMERIC_STARTS]),
    validPattern: VALID_CONTAINER_CODE,
    validationMessage
  });
})();
