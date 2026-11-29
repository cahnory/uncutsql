/** `Object.freeze` with one signature that returns its argument's type, cheaper to check. */
export const frozen: <T extends object>(value: T) => T = Object.freeze;
