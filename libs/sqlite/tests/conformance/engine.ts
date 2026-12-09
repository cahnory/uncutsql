/** What a conformance module uses of a driver's connection. */
export interface Connection {
  readonly all: (sql: string) => readonly Readonly<Record<string, unknown>>[];
  readonly close: () => void;
  readonly exec: (sql: string) => void;
}

/** The engine a driver registers a conformance module on. */
export interface Engine<C extends Connection> {
  readonly connector: (target: string, access: "write") => C;
  readonly name: string;
  readonly skip?: string | boolean | undefined;
}
