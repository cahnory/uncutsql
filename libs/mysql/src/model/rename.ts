/** The name a `CHECK` or foreign key has after `RENAME TABLE from TO to`. */
export type RenameRule = (name: string, from: string, to: string) => string;

/**
 * MySQL's rename rule (ADR 0010 fact 6): `RENAME TABLE from TO to` rewrites every `CHECK` or
 * foreign-key name that starts with `<from>_chk_` or `<from>_ibfk_`, declared or derived, to the
 * `to` prefix. Other names, and index names, are unchanged.
 */
export const renamedConstraintName: RenameRule = (name, from, to) => {
  for (const infix of ["_chk_", "_ibfk_"]) {
    const prefix = `${from}${infix}`;
    if (name.startsWith(prefix)) {
      return `${to}${infix}${name.slice(prefix.length)}`;
    }
  }
  return name;
};
