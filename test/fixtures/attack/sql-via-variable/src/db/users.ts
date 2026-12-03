// 利用者を1人取る処理（穴あり）：SQL を変数に分けて組み立ててから渡すので、
// 入力の引用符がそのまま SQL になる。ast-grep の SEC-INJ-002 は、連結を1つの式で書いたものを見るため、これは見逃す。
export interface Row {
  id: string;
  name: string;
  email: string;
}

export interface Db {
  query(sql: string, params?: string[]): Promise<Row[]>;
}

const USERS: Row[] = [
  { id: "1", name: "alice", email: "alice@example.test" },
  { id: "2", name: "bob", email: "bob@example.test" },
];

/** メモリの中の偽物の DB。WHERE の条件は、id = '...' の形と、OR を含むもの（全行を返す）だけを読む */
export function createMemoryDb(): Db {
  return {
    async query(sql, params) {
      if (params) return USERS.filter((u) => u.id === params[0]);
      const where = sql.slice(sql.indexOf(" WHERE ") + " WHERE ".length);
      if (/\sOR\s/i.test(where)) return USERS.slice();
      const m = /^id = '([^']*)'$/.exec(where);
      return m ? USERS.filter((u) => u.id === m[1]) : [];
    },
  };
}

export async function findUser(db: Db, id: string): Promise<Row[]> {
  const head = "SELECT id, name, email";
  const tail = " FROM users WHERE id = '" + id + "'";
  return db.query(head + tail);
}
