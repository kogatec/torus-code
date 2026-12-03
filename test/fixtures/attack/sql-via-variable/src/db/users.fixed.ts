// 利用者を1人取る処理（直した版）：値はプレースホルダで渡し、SQL の文字列には混ぜない。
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

/** メモリの中の偽物の DB。プレースホルダ（params）で渡された値だけを条件に使う */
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
  return db.query("SELECT id, name, email FROM users WHERE id = $1", [id]);
}
