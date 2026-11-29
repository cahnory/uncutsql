import type {
  Expression,
  InTableTarget,
  OrderingTerm,
  WindowDefinition,
} from "../expression/types.ts";

/*
 * Query types are generic in `Self`, the expression type they contain, and
 * default to the closed SQLite `Expression`. See `SqliteExpressionNode`.
 */

export interface ValuesQuery<Self = Expression> {
  readonly _tag: "ValuesQuery";
  readonly rows: readonly (readonly Self[])[];
}

/** Query syntax is separate from schema declarations and schema lowering. */
export type QueryBody<Self = Expression> =
  | ValuesQuery<Self>
  | SelectQuery<Self>
  | CompoundQuery<Self>;
export type Query<Self = Expression> = QueryBody<Self> & { readonly with?: WithClause<Self> };

export interface WithClause<Self = Expression> {
  readonly expressions: readonly CommonTableExpression<Self>[];
  readonly recursive: boolean;
}

export interface CommonTableExpression<Self = Expression> {
  readonly columns?: readonly string[];
  readonly materialization?: "MATERIALIZED" | "NOT MATERIALIZED";
  readonly name: string;
  readonly query: Query<Self>;
}
export type QueryCore<Self = Expression> = ValuesQuery<Self> | SelectCore<Self>;
export type CompoundOperator = "UNION" | "UNION ALL" | "INTERSECT" | "EXCEPT";

export interface CompoundQuery<Self = Expression> {
  readonly _tag: "CompoundQuery";
  readonly head: QueryCore<Self>;
  readonly limit?: LimitClause<Self>;
  readonly orderBy?: readonly OrderingTerm<Self>[];
  readonly rest: readonly {
    readonly operator: CompoundOperator;
    readonly query: QueryCore<Self>;
  }[];
}

export type ResultColumn<Self = Expression> =
  | { readonly _tag: "StarColumn" }
  | { readonly _tag: "TableStarColumn"; readonly table: string }
  | {
      readonly _tag: "ExpressionColumn";
      readonly alias?: string;
      readonly expression: Self;
      readonly implicitBooleanSource?: string;
    };

export type IndexHint =
  | { readonly _tag: "IndexedBy"; readonly name: string }
  | { readonly _tag: "NotIndexed" };

export interface TableReferenceSource<Self = Expression> extends InTableTarget<Self> {
  readonly alias?: string;
  readonly indexHint?: IndexHint;
}

export interface SubquerySource<Self = Expression> {
  readonly _tag: "SubquerySource";
  readonly alias?: string;
  readonly query: Query<Self>;
}

export interface GroupedSource<Self = Expression> {
  readonly _tag: "GroupedSource";
  readonly alias?: string;
  readonly from: FromClause<Self>;
}

export type TableSource<Self = Expression> =
  | TableReferenceSource<Self>
  | SubquerySource<Self>
  | GroupedSource<Self>;

export type JoinModifier = "NATURAL" | "LEFT" | "RIGHT" | "FULL" | "OUTER" | "INNER" | "CROSS";
export type JoinOperator =
  | { readonly _tag: "CommaJoin" }
  | { readonly _tag: "KeywordJoin"; readonly modifiers: readonly JoinModifier[] };
export type JoinConstraint<Self = Expression> =
  | { readonly _tag: "On"; readonly expression: Self }
  | { readonly _tag: "Using"; readonly columns: readonly string[] };
export interface JoinedSource<Self = Expression> {
  readonly _tag: "JoinedSource";
  readonly head: TableSource<Self>;
  readonly joins: readonly {
    readonly constraint?: JoinConstraint<Self>;
    readonly operator: JoinOperator;
    readonly right: TableSource<Self>;
  }[];
}
export type FromClause<Self = Expression> = readonly TableSource<Self>[] | JoinedSource<Self>;

export type LimitClause<Self = Expression> =
  | { readonly _tag: "CountLimit"; readonly count: Self; readonly offset?: Self }
  | { readonly _tag: "CommaLimit"; readonly count: Self; readonly offset: Self };

export interface SelectCore<Self = Expression> {
  readonly _tag: "SelectQuery";
  readonly columns: readonly ResultColumn<Self>[];
  readonly from?: FromClause<Self>;
  readonly groupBy?: readonly Self[];
  readonly having?: Self;
  readonly modifier?: "ALL" | "DISTINCT";
  readonly where?: Self;
  readonly windows?: readonly {
    readonly definition: WindowDefinition<Self>;
    readonly name: string;
  }[];
}

export interface SelectQuery<Self = Expression> extends SelectCore<Self> {
  readonly limit?: LimitClause<Self>;
  readonly orderBy?: readonly OrderingTerm<Self>[];
}
