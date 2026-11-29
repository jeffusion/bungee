import type { Database } from 'bun:sqlite';
import type { Migration } from './migration.types';

export const REQUEST_LOG_SCOPE: Migration = {
  version: '008', name: 'request_log_scope',
  up(db: Database): void {
    // Rebuild from the deployed definition to retain every column, constraint and index.
    const table=db.query<{sql:string},[]>('SELECT sql FROM sqlite_master WHERE type=\'table\' AND name=\'access_logs\'').get()!;
    const indexes=db.query<{sql:string},[]>("SELECT sql FROM sqlite_master WHERE tbl_name='access_logs' AND type IN ('index','trigger') AND sql IS NOT NULL").all();
    const sequence=db.query<{seq:number},[]>("SELECT seq FROM sqlite_sequence WHERE name='access_logs'").get()?.seq;
    const definition=table.sql.replace(/status INTEGER NOT NULL/i,'status INTEGER').replace(/CREATE TABLE\s+"?access_logs"?/i,'CREATE TABLE request_log_rows');
    if (definition===table.sql || /status INTEGER NOT NULL/i.test(definition)) throw new Error('request_log_schema_invalid');
    db.run(definition);
    db.run('INSERT INTO request_log_rows SELECT * FROM access_logs');
    db.run('DROP TABLE access_logs');
    db.run('ALTER TABLE request_log_rows RENAME TO access_logs');
    if(sequence!==undefined) db.query("UPDATE sqlite_sequence SET seq=MAX(seq,?) WHERE name='access_logs'").run(sequence);
    for(const index of indexes) db.run(index.sql);
    db.run("ALTER TABLE access_logs ADD COLUMN scope TEXT NOT NULL DEFAULT 'request' CHECK(scope IN ('request','connection'))");
    db.run('ALTER TABLE access_logs ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0)');
    db.run('ALTER TABLE access_logs ADD COLUMN evidence_json TEXT CHECK(evidence_json IS NULL OR json_valid(evidence_json))');
    db.run("UPDATE access_logs SET evidence_json=json_object('record',json(record_json),'httpStatus',status,'transportOutcome',transport_outcome,'protocolOutcome',protocol_outcome)");
    db.run("UPDATE access_logs SET scope='connection',main_request=1 WHERE transport_type='websocket' AND record_kind='access'");
    db.run(`UPDATE access_logs SET scope='connection' WHERE record_kind='attempt'
      AND (parent_request_id IN (SELECT request_id FROM access_logs WHERE scope='connection')
        OR (transport_type='websocket' AND access_id IN (SELECT request_id FROM access_logs WHERE scope='connection')))
      AND NOT EXISTS(SELECT 1 FROM access_logs operation WHERE operation.record_kind='operation'
        AND operation.request_id IN (access_logs.operation_id,access_logs.parent_request_id))`);
    db.run('ALTER TABLE request_log_facts ADD COLUMN evidence TEXT CHECK(evidence IS NULL OR json_valid(evidence))');
    db.run('ALTER TABLE request_log_facts ADD COLUMN jsonl_result TEXT');
    db.run('ALTER TABLE request_log_facts ADD COLUMN jsonl_pending INTEGER NOT NULL DEFAULT 0 CHECK(jsonl_pending IN (0,1))');
    db.run('ALTER TABLE request_log_facts ADD COLUMN connection_id TEXT');
    db.run('ALTER TABLE request_log_facts ADD COLUMN required_output_sequence INTEGER');
    db.run('ALTER TABLE request_log_facts ADD COLUMN delivery_closed INTEGER NOT NULL DEFAULT 0 CHECK(delivery_closed IN (0,1))');
    let afterId:string|undefined;
    while(true){
      const rows=afterId===undefined
        ?db.query<any,[]>('SELECT *,CAST(id AS TEXT) AS scan_id FROM access_logs ORDER BY id LIMIT 256').all()
        :db.query<any,[string]>('SELECT *,CAST(id AS TEXT) AS scan_id FROM access_logs WHERE id>CAST(? AS INTEGER) ORDER BY id LIMIT 256').all(afterId);
      if(!rows.length)break;
      for(const row of rows){
        const source=db.query<any,[string]>('SELECT * FROM request_log_facts WHERE request_id=?').get(row.request_id);
        const record=row.record_json?JSON.parse(row.record_json):undefined;
        const facts=source?JSON.parse(source.facts):undefined;
        const unconfirmed={state:'unconfirmed',reason:'historical_evidence_insufficient'};
        let result:any=unconfirmed;
        const historicalHttp=row.transport_type==='http' && row.record_kind==='access';
        const observedTransport=['pending','completed','failed','cancelled'].includes(row.transport_outcome);
        const diagnosticResponse=row.main_request===0 && ((row.record_kind==='operation' && row.transport_type==='http')
          || (row.record_kind==='attempt' && observedTransport && (row.transport_type==='http' || row.scope==='connection')));
        const validStatus=Number.isInteger(row.status) && row.status>=100 && row.status<=599;
        let status:number|null=validStatus && ((!facts && historicalHttp) || diagnosticResponse) ? row.status : null;
        let publicHttp=historicalHttp && !facts;
        const previousResult=record?JSON.stringify(record.result):null;
        if(facts){
          if(facts.init)facts.init.scope=row.scope;
          if(facts.transport)facts.transport.revision=1;
          if(facts.semantic){
            facts.semantic.revision=1;
            if(facts.semantic.candidate)delete facts.semantic.candidate.acceptClientDisconnect;
          }
          const init=facts.init,transport=facts.transport?.transport,semantic=facts.semantic;
          if(init?.transportType==='websocket')delete facts.transport;
          const bound=init && (!facts.transport || facts.transport.ownerId===init.ownerId)
            && (!semantic || (facts.binding && facts.binding.ownerId===init.ownerId
              && facts.binding.observationOwnerId===semantic.observationOwnerId && semantic.ownerId===init.ownerId));
          if(source.settled===0)result={state:'running'};
          if(bound && init.transportType==='http'){
            if(transport?.transportType==='http'){status=transport.httpStatus;publicHttp=true;}
            const closed=semantic?.kind==='closed'?semantic:undefined,candidate=closed?.candidate;
            const ended=transport && transport.outcome!=='pending';
            if(closed && ended && candidate?.basis==='protocol' && candidate.state==='failed') result={state:'failed',basis:'protocol',code:candidate.code};
            else if(transport?.outcome==='failed') result={state:'failed',basis:'transport',code:transport.code};
            else if(transport?.outcome==='completed' && status!==null && status>=400) result={state:'failed',basis:'http',code:String(status)};
            else if(closed && transport?.outcome==='cancelled') result={state:'cancelled',basis:'transport',code:transport.code};
            else if(closed?.observation==='complete' && transport?.outcome==='completed' && status!==null && status>=200 && status<400){
              if(candidate?.basis==='protocol' && candidate.state==='succeeded') result={state:'succeeded',basis:'protocol',code:candidate.code};
              else if(!closed.claim?.requireTerminal && !candidate) result={state:'succeeded',basis:'http',code:String(status)};
              else if(candidate?.basis==='protocol' && ['incomplete','cancelled'].includes(candidate.state)) result={state:candidate.state,basis:'protocol',code:candidate.code};
            }
          }
          facts.result=result;
          if(result.state==='running')delete facts.settledAt;
          const correction=source.jsonl_claimed && previousResult!==JSON.stringify(result) && result.state!=='running';
          db.query(`UPDATE request_log_facts SET evidence=facts,facts=?,settled=?,jsonl_result=?,jsonl_pending=?,
          connection_id=?,required_output_sequence=? WHERE request_id=?`)
            .run(JSON.stringify(facts),Number(result.state!=='running'),source.jsonl_claimed?previousResult:null,Number(!!correction),
              facts.init?.scope==='request' && facts.init.transportType==='websocket'?facts.init.connectionId??null:null,
              facts.semantic?.kind==='closed'?facts.semantic.requiredOutputSequence??null:null,row.request_id);
        }else if(record){
          const projected=record.result;
          if(projected?.basis==='protocol' && ['failed','incomplete','cancelled'].includes(projected.state)) result=projected;
          else if((historicalHttp || row.scope==='connection') && ['failed','cancelled'].includes(row.transport_outcome)) {
            result={state:row.transport_outcome,basis:'transport',code:row.transport_code??undefined};
          }else if(historicalHttp && row.transport_outcome==='completed' && status!==null && status>=400) {
            result={state:'failed',basis:'http',code:String(status)};
          }
        }
        if(record){
          record.scope=row.scope;
          record.result=result;
          if(result.state==='running')delete record.settledAt;
          if(record.transportType==='http'){
            record.transport=publicHttp && facts ? facts.transport.transport : {transportType:'http',
              httpStatus:row.main_request===1?status:null,outcome:publicHttp && observedTransport?row.transport_outcome:'unknown',
              observedAt:record.startedAt+row.duration,code:publicHttp && observedTransport?row.transport_code??undefined:undefined};
          }else{
            const historicalConnection=!facts && row.scope==='connection';
            const delivery=historicalConnection && ['failed','cancelled'].includes(row.transport_outcome) ? row.transport_outcome : undefined;
            record.transport={transportType:'websocket',httpStatus:null,observedAt:record.startedAt+row.duration,
              delivery,code:delivery?row.transport_code??undefined:undefined,closeCode:historicalConnection?row.close_code??undefined:undefined};
          }
          const serialized=JSON.stringify(record);
          db.query('UPDATE access_logs SET record_json=?,result_state=?,status=? WHERE id=?')
            .run(serialized,result.state,status,row.id);
          if(serialized!==row.record_json || status!==row.status){
            db.run('UPDATE request_log_cursor SET value=value+1 WHERE singleton=1');
            db.query('UPDATE access_logs SET change_id=(SELECT value FROM request_log_cursor WHERE singleton=1) WHERE id=?').run(row.id);
          }
        }else if(row.status!==status){
          db.run('UPDATE request_log_cursor SET value=value+1 WHERE singleton=1');
          db.query('UPDATE access_logs SET status=?,change_id=(SELECT value FROM request_log_cursor WHERE singleton=1) WHERE id=?').run(status,row.id);
        }
      }
      afterId=rows.at(-1)!.scan_id;
    }
    // Orphan facts retain their evidence and current shape until normal admission/retention.
    let afterRowid:string|undefined;
    while(true){
      const rows=afterRowid===undefined
        ?db.query<any,[]>(`SELECT rowid,*,CAST(rowid AS TEXT) AS scan_rowid FROM request_log_facts
          WHERE NOT EXISTS(SELECT 1 FROM access_logs WHERE request_id=request_log_facts.request_id)
          ORDER BY rowid LIMIT 256`).all()
        :db.query<any,[string]>(`SELECT rowid,*,CAST(rowid AS TEXT) AS scan_rowid FROM request_log_facts
          WHERE rowid>CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM access_logs WHERE request_id=request_log_facts.request_id)
          ORDER BY rowid LIMIT 256`).all(afterRowid);
      if(!rows.length)break;
      for(const source of rows){
        const facts=JSON.parse(source.facts);
        if(facts.init)facts.init.scope='request';
        if(facts.transport)facts.transport.revision=1;
        if(facts.semantic){facts.semantic.revision=1;if(facts.semantic.candidate)delete facts.semantic.candidate.acceptClientDisconnect;}
        delete facts.result;
        db.query('UPDATE request_log_facts SET evidence=facts,facts=?,settled=0 WHERE request_id=?').run(JSON.stringify(facts),source.request_id);
      }
      afterRowid=rows.at(-1)!.scan_rowid;
    }
    db.run('ALTER TABLE request_log_facts DROP COLUMN jsonl_claimed');
    db.run('CREATE INDEX idx_access_log_scope ON access_logs(scope,main_request,timestamp)');
    db.run('CREATE INDEX idx_request_log_delivery ON request_log_facts(connection_id,required_output_sequence) WHERE delivery_closed=0');
    db.run('CREATE INDEX idx_request_log_jsonl_pending ON request_log_facts(request_id) WHERE jsonl_pending=1');
    db.run('ALTER TABLE request_log_facts ADD COLUMN kernel_boot_id TEXT');
    db.run('CREATE TABLE request_log_ingress_owners (lock_id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL)');
    db.run('CREATE INDEX idx_request_log_pending_owner ON request_log_facts(request_id) WHERE owner_pending=1');
  },
};
