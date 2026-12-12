(() => {
  "use strict";

  const FORBIDDEN_LETTERS = new Set(["A", "E", "F", "G", "H", "I", "J", "K", "L", "N", "O", "Q", "U", "V", "W", "X", "Y"]);
  const VALID_NUMERIC_STARTS = new Set(["3", "7", "8"]);
  const VALID_CONTAINER_CODE = typeof STANDARD_CONTAINER_CODE === "undefined"
    ? /^(?:[BCD]\d{5}|(?:ZM|TR|PS)\d{4}|[378]\d{5})$/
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
      return "This does not match a valid container format. Verify all six characters before saving.";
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
