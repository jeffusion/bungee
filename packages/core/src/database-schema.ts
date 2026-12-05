import type { Database } from 'bun:sqlite';
import { sqliteAll } from './config-storage/sqlite-query';
type SchemaRow = { readonly name: string; readonly sql: string | null };
type TableListRow = { readonly name: string; readonly type: string; readonly ncol: number; readonly wr: number; readonly strict: number };
type ColumnRow = {
  readonly cid: number; readonly name: string; readonly type: string; readonly notnull: number;
  readonly dflt_value: string | null; readonly pk: number; readonly hidden: number;
};
type ForeignKeyRow = {
  readonly id: number; readonly seq: number; readonly table: string; readonly from: string; readonly to: string;
  readonly on_update: string; readonly on_delete: string; readonly match: string;
};
type IndexRow = { readonly name: string; readonly unique: number; readonly origin: string; readonly partial: number };
type IndexColumnRow = {
  readonly seqno: number; readonly cid: number; readonly name: string | null;
  readonly desc: number; readonly coll: string; readonly key: number;
};

function normalizedSql(sql: string | null): string {
  return (sql ?? '').match(/'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]|[^'"`\[]+/g)?.map(token => /^['"`\[]/.test(token) ? token : token.replace(/\s+/g,' ')).join('').trim() ?? '';
}

export function databaseSchemaDescriptor(db: Database): string {
  const definitions = new Map(sqliteAll<SchemaRow, []>(db, `SELECT name,sql FROM sqlite_schema
    WHERE type='table' AND name NOT LIKE 'sqlite_%'`).map((row) => [row.name, row.sql]));
  const tables = sqliteAll<TableListRow, []>(db, `SELECT name,type,ncol,wr,strict FROM pragma_table_list
    WHERE schema='main' AND name NOT LIKE 'sqlite_%' ORDER BY name`);
  const objects = sqliteAll<SchemaRow & { readonly type: string; readonly tbl_name: string }, []>(db, `SELECT type,name,tbl_name,sql
    FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name`).map((row) => ({
      name: row.name, sql: normalizedSql(row.sql), table: row.tbl_name, type: row.type,
    }));
  // Select and construct keys in sorted order so the descriptor can be serialized directly.
  const columns = db.query<ColumnRow, [string]>(`SELECT cid,dflt_value,hidden,name,"notnull",pk,type
    FROM pragma_table_xinfo(?) ORDER BY cid`);
  const foreignKeys = db.query<ForeignKeyRow, [string]>(`SELECT "from",id,"match",on_delete,on_update,seq,"table","to"
    FROM pragma_foreign_key_list(?) ORDER BY id,seq`);
  const indexes = db.query<IndexRow, [string]>('SELECT name,"unique",origin,partial FROM pragma_index_list(?)');
  const indexColumns = db.query<IndexColumnRow, [string]>('SELECT cid,coll,"desc",key,name,seqno FROM pragma_index_xinfo(?)');
  return JSON.stringify({
    objects,
    tables: tables.map((table) => ({
      columns: columns.all(table.name),
      foreignKeys: foreignKeys.all(table.name),
      indexes: indexes.all(table.name).map((index) => {
        const item = {
          columns: indexColumns.all(index.name),
          origin: index.origin,
          partial: index.partial,
          unique: index.unique,
        };
        return { key: JSON.stringify(item), item };
      }).sort((left, right) => left.key.localeCompare(right.key)).map(({ item }) => item),
      name: table.name,
      ncol: table.ncol,
      sql: normalizedSql(definitions.get(table.name) ?? null),
      strict: table.strict,
      type: table.type,
      wr: table.wr,
    })),
  });
}
