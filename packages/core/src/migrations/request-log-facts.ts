import type { Database } from 'bun:sqlite';
import type { Migration } from './migration.types';

export const REQUEST_LOG_FACTS: Migration = {
  version: '007', name: 'request_log_facts',
  up(db: Database): void {
    db.run(`CREATE TABLE request_log_facts (
      request_id TEXT PRIMARY KEY, facts TEXT NOT NULL CHECK(json_valid(facts)),
       deadline INTEGER, settled INTEGER NOT NULL DEFAULT 0 CHECK(settled IN (0,1)),
       owner_pending INTEGER NOT NULL DEFAULT 1 CHECK(owner_pending IN (0,1)),
      jsonl_claimed INTEGER NOT NULL DEFAULT 0 CHECK(jsonl_claimed IN (0,1)),
      received_at INTEGER NOT NULL)`);
    db.run('CREATE TABLE request_log_retention(id INTEGER PRIMARY KEY CHECK(id=1),cutoff INTEGER NOT NULL)');
    db.run('INSERT INTO request_log_retention VALUES(1,0)');
    db.run('CREATE INDEX idx_request_log_deadline ON request_log_facts(deadline) WHERE deadline IS NOT NULL');
    db.run("CREATE INDEX idx_request_log_owner ON request_log_facts(json_extract(facts,'$.init.ownerId')) WHERE owner_pending=1");
    db.run("CREATE INDEX idx_request_log_observer ON request_log_facts(json_extract(facts,'$.binding.observationOwnerId')) WHERE owner_pending=1");
    db.run("CREATE INDEX idx_request_log_binding_owner ON request_log_facts(json_extract(facts,'$.binding.ownerId')) WHERE owner_pending=1");
    db.run("CREATE INDEX idx_request_log_transport_owner ON request_log_facts(json_extract(facts,'$.transport.ownerId')) WHERE owner_pending=1");
    db.run(`CREATE TABLE request_log_owner_ends (
      owner_id TEXT PRIMARY KEY, ended_at INTEGER NOT NULL, reason TEXT NOT NULL)`);
    db.run('ALTER TABLE access_logs ADD COLUMN record_json TEXT CHECK(record_json IS NULL OR json_valid(record_json))');
    db.run(`ALTER TABLE access_logs ADD COLUMN result_state TEXT CHECK(result_state IN
      ('running','succeeded','failed','cancelled','incomplete','unconfirmed'))`);
    db.run('ALTER TABLE access_logs ADD COLUMN main_request INTEGER NOT NULL DEFAULT 0 CHECK(main_request IN (0,1))');
    db.run('ALTER TABLE access_logs ADD COLUMN change_id INTEGER NOT NULL DEFAULT 0');
    db.run('UPDATE access_logs SET change_id=id');
    db.run('CREATE TABLE request_log_cursor (singleton INTEGER PRIMARY KEY CHECK(singleton=1), value INTEGER NOT NULL)');
    db.run('INSERT INTO request_log_cursor SELECT 1,COALESCE(MAX(change_id),0) FROM access_logs');
    db.run('CREATE INDEX idx_access_log_change ON access_logs(change_id)');
    // Historical HTTP operations are diagnostics of the access row, not extra requests.
    db.run(`UPDATE access_logs SET main_request = CASE
      WHEN record_kind = 'access' AND transport_type = 'http' THEN 1
      WHEN record_kind = 'operation' AND transport_type = 'websocket' THEN 1
      WHEN record_kind IS NULL AND transport_type = 'http' AND COALESCE(is_failover_attempt,0)=0
        AND request_type = 'final' THEN 1 ELSE 0 END`);
    for (const column of ['req_body_id','resp_body_id','req_header_id','resp_header_id','original_req_header_id','original_req_body_id']) {
      db.run(`UPDATE access_logs AS main SET ${column}=COALESCE(${column},(
        SELECT diagnostic.${column} FROM access_logs diagnostic
        WHERE diagnostic.access_id=main.request_id AND diagnostic.request_id<>main.request_id AND diagnostic.${column} IS NOT NULL
        ORDER BY CASE diagnostic.record_kind WHEN 'operation' THEN 0 ELSE 1 END,diagnostic.attempt_number DESC,diagnostic.id DESC LIMIT 1))
        WHERE main.main_request=1 AND main.transport_type='http'`);
    }
    // Only immutable semantic fields are read after earlier rows have been converted.
    const operation = db.query<any, [string]>(`SELECT record_kind,protocol,operation,protocol_outcome,protocol_code,observation_outcome,success
      FROM access_logs WHERE access_id=? AND access_id<>'' AND record_kind='operation' AND transport_type='http'
      ORDER BY timestamp DESC,id DESC LIMIT 1`);
    const availability = (ref: string | null) => ref ? { state: 'available', ref } : { state: 'unavailable', reason: 'not_captured' };
    let afterId: string | undefined;
    while (true) {
      const rows = afterId === undefined
        ? db.query<any, []>('SELECT *,CAST(id AS TEXT) AS scan_id FROM access_logs ORDER BY id LIMIT 256').all()
        : db.query<any, [string]>('SELECT *,CAST(id AS TEXT) AS scan_id FROM access_logs WHERE id>CAST(? AS INTEGER) ORDER BY id LIMIT 256').all(afterId);
      if (!rows.length) break;
      for (const row of rows) {
        const transportType = row.transport_type === 'websocket' ? 'websocket' : 'http';
        const semantic = transportType === 'http' && row.main_request
          ? operation.get(row.request_id) ?? row : row;
        const native = (ref: string | null) => ({ capture: ref ? { state: 'available' } : { state: 'unavailable', reason: 'not_captured' },
          projection: 'partial', contentRef: { state: 'unavailable', reason: 'not_projected' }, nativeRef: availability(ref) });
        // No historical close/101 or success flag proves the semantic+delivery barrier.
        const publicHttp = row.transport_type === 'http' && row.record_kind === 'access';
        const protocolOutcome = semantic.record_kind === 'operation' ? semantic.protocol_outcome : null;
        const result = protocolOutcome === 'failed' ? { state: 'failed', basis: 'protocol', code: semantic.protocol_code ?? undefined }
          : publicHttp && row.transport_outcome === 'failed' ? { state: 'failed', basis: 'transport', code: row.transport_code ?? undefined }
          : publicHttp && row.transport_outcome === 'cancelled' ? { state: 'cancelled', basis: 'transport', code: row.transport_code ?? undefined }
          : publicHttp && row.transport_outcome === 'completed' && row.status >= 400 && row.status <= 599
            ? { state: 'failed', basis: 'http', code: String(row.status) }
          : protocolOutcome === 'incomplete' ? { state: 'incomplete', basis: 'protocol', code: semantic.protocol_code ?? undefined }
          : protocolOutcome === 'cancelled' ? { state: 'cancelled', basis: 'protocol', code: semantic.protocol_code ?? undefined }
           : transportType === 'http' && row.transport_outcome === 'completed' && row.status >= 200 && row.status < 400
               && semantic.record_kind==='operation' && !!semantic.protocol && !!semantic.operation
               && semantic.observation_outcome === 'complete' && semantic.protocol_outcome === 'completed' && semantic.success === 1
              ? { state: 'succeeded', basis: 'protocol', code: semantic.protocol_code ?? undefined }
            : { state: 'unconfirmed', reason: 'historical_evidence_insufficient' };
        const record = { requestId: row.request_id, accessId: row.access_id ?? row.parent_request_id ?? row.request_id,
          transportType, startedAt: row.timestamp, method: row.method,
          path: row.path, query: row.query ?? undefined, routePath: row.route_path ?? undefined,
          upstream: row.upstream ?? undefined, transformer: row.transformer ?? undefined, transformedPath: row.transformed_path ?? undefined,
          authSuccess: row.auth_success === null ? undefined : row.auth_success === 1, authLevel: row.auth_level ?? undefined,
          errorMessage: row.error_message ?? undefined, reqHeaderId: row.req_header_id ?? undefined, respHeaderId: row.resp_header_id ?? undefined,
          originalReqHeaderId: row.original_req_header_id ?? undefined, processingSteps: row.processing_steps ? JSON.parse(row.processing_steps) : undefined,
          protocol: semantic.protocol ?? undefined, operation: semantic.operation ?? undefined,
          settledAt: row.timestamp + row.duration, observation: semantic.observation_outcome === 'complete' ? 'complete' : 'lost', requireTerminal: !!semantic.protocol,
          // HTTP request bodies were outbound; WS capture also used original_req_body_id for client messages.
          input: native(row.original_req_body_id), output: native(row.resp_body_id), result,
          transport: transportType === 'http' ? { transportType, httpStatus: row.status || null,
            outcome: row.transport_outcome ?? 'unknown', observedAt: row.timestamp + row.duration, code: row.transport_code ?? undefined }
            : { transportType, httpStatus: null, observedAt: row.timestamp + row.duration, closeCode: row.close_code ?? undefined } };
        db.query('UPDATE access_logs SET record_json=?,result_state=? WHERE id=?')
          .run(JSON.stringify(record), result.state, row.id);
      }
      afterId = rows.at(-1)!.scan_id;
    }
    db.run('CREATE INDEX idx_access_log_result ON access_logs(main_request,result_state,timestamp)');
    db.run('DROP INDEX idx_success');
    db.run('ALTER TABLE access_logs DROP COLUMN success');
  },
};
