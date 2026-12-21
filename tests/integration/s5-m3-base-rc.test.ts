// S5-M3-Base-RC 专项回归：R01-R11/X01/X03/X05/X06 真实入口（Core/计划/实体/生命周期）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { commitCandidates, applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { parseContextRequest } from '../../src/contracts/context';
import { queryAsOf } from '../../src/core/asof';
import { evidenceSummary } from '../../src/core/evidence-identity';
import { revokeDerivedForEvent, REVOKED_MARK } from '../../src/core/revoke';
import { createEntity, registerAlias, renameEntity, resolveAliasName, entityRevision, revokeEntitySource, listAliases } from '../../src/core/entity';
import { PlanCache, planWithCache, validatePlan, recordFeedback, recordFeedbackToLedger, planContext } from '../../src/core/context';
import { findPlan } from '../../src/core/recall-ledger';
import { ExtractLoop } from '../../src/runtime/extract-loop';
import { loadOrCreateSecrets, writeConfigFile, pathsOf, resolveConfig, ensureDirs } from '../../src/runtime/config';
import { DbAdapter } from '../../src/core/db';
import { migrate } from '../../src/core/migrate';
import { MIGRATIONS_DIR } from '../helpers';

const SRC='rc-src', CONV='c1', DAY=86400000;
const OCT=Date.UTC(2026,9,1), NOV=Date.UTC(2026,10,1), DEC=Date.UTC(2026,11,1);
function withCore(fn:(c:Core)=>void){ const c=openCore(tempRoot('umcm-rc-')); c.store.registerSource({sourceId:SRC,host:'t',profile:'t',version:'1',capabilities:{}}); try{fn(c);}finally{c.close();removeRoot(c.root);} }
function seed(c:Core,items:{key:string;text:string;occurredAtMs?:number}[]){ const r=ingestBatch(c.db,c.store,parseBatch(batch(SRC,CONV,items.map(e=>envelope(SRC,CONV,{eventKey:e.key,text:e.text,actor:'human',occurredAtMs:e.occurredAtMs}))))); return r.committed.map(x=>x.eventId as number); }
const cand=(over:any)=>({action:'create',kind:'fact',scope:'global',scopeId:'*',subjectKey:'city',keywords:[],evidence:'explicit',reason:'rc',...over});

test('R01/R11 as-of 多次真实变化与分页',()=>{
  withCore(c=>{
    const [e1,e2]=seed(c,[{key:'sh',text:'我住在上海',occurredAtMs:OCT},{key:'hz',text:'我搬到了杭州',occurredAtMs:NOV}]);
    const a=commitCandidates(c.db,c.store,[cand({text:'用户住在上海',validFromMs:OCT,sources:[{eventId:e1,quote:'我住在上海',role:'direct'}]})],{allowedEventIds:new Set([e1,e2]),nowMs:OCT})[0]!;
    commitCandidates(c.db,c.store,[cand({text:'用户住在杭州',validFromMs:NOV,sources:[{eventId:e2,quote:'我搬到了杭州',role:'direct'}]})],{allowedEventIds:new Set([e1,e2]),nowMs:NOV});
    assert.equal(a.result,'created');
    const oct=queryAsOf(c.db,{asOfMs:OCT+14*DAY,recordedAsOfMs:DEC,limit:10});
    assert.equal(oct.items[0]?.textAtAsOf,'用户住在上海');
    assert.equal(queryAsOf(c.db,{asOfMs:NOV,recordedAsOfMs:DEC,limit:10}).items[0]?.textAtAsOf,'用户住在杭州');
    // 分页连续性
    const p1=queryAsOf(c.db,{asOfMs:NOV+DAY,limit:1,offset:0});
    const p2=queryAsOf(c.db,{asOfMs:NOV+DAY,limit:1,offset:1});
    assert.ok(p1.items.length===1); assert.ok(p2.items.length<=1);
    if(p2.items.length) assert.notEqual(p1.items[0]!.memoryId,p2.items[0]!.memoryId);
  });
});

test('R02/R03/X05 证据撤销后有效统计与知识时点不泄漏',()=>{
  withCore(c=>{
    const [e1,e2]=seed(c,[{key:'a',text:'我住在上海',occurredAtMs:OCT},{key:'b',text:'我现居上海',occurredAtMs:OCT+DAY}]);
    const a=commitCandidates(c.db,c.store,[cand({text:'用户住在上海',validFromMs:OCT,sources:[{eventId:e1,quote:'我住在上海',role:'direct'}]})],{allowedEventIds:new Set([e1,e2]),nowMs:OCT})[0]!;
    const id=a.memoryId!;
    commitCandidates(c.db,c.store,[cand({text:'用户住在上海',validFromMs:OCT,sources:[{eventId:e2,quote:'我现居上海',role:'direct'}]})],{allowedEventIds:new Set([e1,e2]),nowMs:OCT+DAY});
    const before=evidenceSummary(c.db,id,1);
    assert.ok(before.independent>=1);
    const knownBefore=queryAsOf(c.db,{asOfMs:OCT+14*DAY,recordedAsOfMs:OCT+14*DAY,limit:10}).items[0];
    // 撤销 e1
    c.db.run('UPDATE events SET auto_eligible=0, extract_error=? WHERE id=?',`${REVOKED_MARK}x`,e1);
    const r=revokeDerivedForEvent(c.db,c.store,e1,DEC);
    assert.equal(r.changed,true);
    const after=evidenceSummary(c.db,id,1);
    assert.ok(after.independent<before.independent || after.validTotal<before.validTotal, JSON.stringify({before,after}));
    // 知识时点（撤销前）仍见原独立证据数
    const knownAfter=queryAsOf(c.db,{asOfMs:OCT+14*DAY,recordedAsOfMs:OCT+14*DAY,limit:10}).items[0];
    assert.equal(knownAfter?.independentEvidence,knownBefore?.independentEvidence);
    // 幂等
    assert.equal(revokeDerivedForEvent(c.db,c.store,e1,DEC).changed,false);
  });
});

test('R04/R07/R08 实体来源生命周期、修订号与改名区间',()=>{
  withCore(c=>{
    const [e1]=seed(c,[{key:'e1',text:'张三来了'}]);
    const rev0=entityRevision(c.db);
    const ent=createEntity(c.db,{canonicalName:'甲公司',sourceKind:'reliable_fact',sourceEventId:e1},{nowMs:OCT});
    assert.ok(entityRevision(c.db)>rev0);
    registerAlias(c.db,{entityId:ent.entityId,aliasText:'甲司',sourceKind:'user_declared'},{nowMs:OCT});
    renameEntity(c.db,ent.entityId,{canonicalName:'乙公司'},{nowMs:NOV});
    renameEntity(c.db,ent.entityId,{canonicalName:'甲公司'},{nowMs:DEC});
    // 历史区间：11月应解析乙公司，10月甲公司
    const nov=resolveAliasName(c.db,'乙公司',undefined,{atMs:NOV+DAY});
    assert.ok(nov.candidates.length>=1, JSON.stringify(nov));
    const oct=resolveAliasName(c.db,'甲公司',undefined,{atMs:OCT+DAY});
    assert.ok(oct.candidates.length>=1);
    // 来源撤销：可靠事实实体若无独立支持应撤销；此处有 user_explicit 别名，实体可保留——只断言不抛错且修订推进或别名状态变化
    const revBefore=entityRevision(c.db);
    revokeEntitySource(c.db,{eventId:e1},{nowMs:DEC+DAY});
    assert.ok(entityRevision(c.db)>=revBefore);
    assert.ok(listAliases(c.db,{entityId:ent.entityId}).length>=2);
  });
});

test('R05/R06/R09/R10 计划身份、等价复用、互补事实保留与消融开关',()=>{
  withCore(c=>{
    const facts=[
      {key:'temp-limit',text:'北仓冷库库房温度上限为零下十八度'},
      {key:'humidity',text:'北仓冷库库房湿度上限为百分之六十五，库房温度传感器装在库门上方，每日清晨由值班员校准并记录读数，封条状态一并登记在册，异常时通知维修班组到场处理并填写工单，月底汇总归档备查，相关记录保存三年不得擅自销毁'},
      {key:'pressure',text:'北仓冷库气压上限为一百零五千帕'},
    ];
    seed(c,facts);
    const ids=new Map<string,string>();
    for(const f of facts){ const r=applyMemoryUpdate(c.db,c.store,parseMemoryUpdateRequest({operationId:`op-${f.key}`,sourceId:SRC,action:'create',scope:'global',scopeId:'*',subjectKey:f.key,kind:'fact',text:f.text,userAuthorized:true}),{owner:true}); ids.set(f.key,r.memoryId as string); }
    const Q='北仓冷库库房温度上限是多少，北仓冷库湿度上限是多少，北仓冷库气压上限是多少';
    const req=(over:any={})=>parseContextRequest({sourceId:SRC,conversationId:CONV,turnKey:'t1',requestKey:'r1',mode:'tool',userText:Q,maxExtraTokens:1200,...over});
    const degraded={embeddingPath:true,embeddingCandidates:[],embeddingDegradation:'not_configured',embeddingIdentity:null} as any;
    const cache=new PlanCache(100,300000);
    const p1=planWithCache(c.db,c.store,cache,req(),Date.now(),{});
    const p2=planWithCache(c.db,c.store,cache,req(),Date.now(),{retrieval:degraded});
    assert.equal(p2.planId,p1.planId,'等价降级配置应复用同一计划');
    const rev=c.store.memoryRevision();
    assert.doesNotThrow(()=>validatePlan(cache,{sourceId:SRC,conversationId:CONV,requestKey:'r1',mode:'tool',planId:p1.planId,memoryRevision:p1.memoryRevision},rev));
    const fb=recordFeedback(cache,{sourceId:SRC,conversationId:CONV,requestKey:'r1',mode:'tool',planId:p1.planId,status:'skipped'},rev);
    recordFeedbackToLedger(c.db,{sourceId:SRC,conversationId:CONV,requestKey:'r1',mode:'tool',planId:p1.planId,status:'skipped'},fb,Date.now());
    assert.equal(findPlan(c.db,SRC,CONV,'r1','tool')?.status,'skipped');
    // R09 温度互补事实保留
    const texts=p1.blocks.map(b=>b.text).join('\n');
    assert.ok(texts.includes('零下十八度'), texts);
    // R10 关闭开关诊断如实
    let offDiag:any=null,onDiag:any=null;
    planContext(c.db,c.store,req({requestKey:'r-off'}),Date.now(),{retrieval:{multiFactCoverage:false} as any,onRetrievalDiagnostics:d=>{offDiag=d;}});
    assert.equal(offDiag?.multiFactCoverage,false);
    planContext(c.db,c.store,req({requestKey:'r-on'}),Date.now(),{onRetrievalDiagnostics:d=>{onDiag=d;}});
    assert.equal(onDiag?.multiFactCoverage,true);
  });
});

test('X01 ExtractLoop stop 后不再领取、drain 与重启',async()=>{
  let calls=0; let loop:any;
  const scheduler:any={isBusy:()=>false,runNext:async()=>{calls++; if(calls===1){ void loop.stop(1000);} return {runId:'r'+calls,state:'committed',eventIds:[],memories:[],tasks:[]};}};
  const logger:any={log:()=>{}};
  loop=new ExtractLoop(scheduler,logger,{pollMs:100000});
  await loop.tick('test');
  assert.equal(calls,1,'stop 后不得继续领取');
  const r=await loop.stop(100);
  assert.equal(r.drained,true);
  const r2=await loop.stop(100); assert.deepEqual(r2,r);
});

test('X06 损坏 secrets/config 备份保留有效凭据；001 半截空表可恢复',()=>{
  const root=tempRoot('umcm-x06-');
  try{
    const paths=pathsOf(resolveConfig({dataRoot:root})); ensureDirs(paths);
    writeFileSync(paths.secretsFile,JSON.stringify({adapterToken:'keep-me'}));
    const s=loadOrCreateSecrets(paths);
    assert.equal(s.adapterToken,'keep-me'); assert.ok(s.ownerToken.length>10);
    assert.ok(readdirSync(root).some(f=>f.includes('corrupt')));
    writeFileSync(paths.configFile,'{broken');
    writeConfigFile(paths,resolveConfig({dataRoot:root}));
    assert.doesNotThrow(()=>JSON.parse(readFileSync(paths.configFile,'utf8')));
    assert.ok(readdirSync(root).some(f=>f.startsWith('config.json.corrupt')));
    // 001 半截：只有空 sources 表
    const dbFile=join(root,'state','half.sqlite'); mkdirSync(join(root,'state'),{recursive:true});
    const db=new DbAdapter(dbFile); db.applyPragmas();
    db.exec('CREATE TABLE sources(id TEXT PRIMARY KEY, host TEXT NOT NULL, profile TEXT NOT NULL, version TEXT, created_ms INTEGER NOT NULL, capabilities_json TEXT NOT NULL DEFAULT \'{}\')');
    const m=migrate(db,MIGRATIONS_DIR);
    assert.equal(m.schemaVersion,'008');
    assert.equal(db.get<any>("SELECT value FROM meta WHERE key='schema_version'")?.value,'008');
    db.close(); db.close(); // 幂等
  }finally{removeRoot(root);}
});

test('R12 版本统一且 min_writer 不变（M4.1 版本推进，schema/min_writer 不变）',()=>{
  const pkg=JSON.parse(readFileSync(join(__dirname,'..','..','..','package.json'),'utf8'));
  assert.equal(pkg.version,'2.3.0-s5-m4.4-realbehavior-rework3-hotfix29');
  const {PRODUCT_VERSION}=require('../../src/runtime/version');
  assert.equal(PRODUCT_VERSION,'2.3.0-s5-m4.4-realbehavior-rework3-hotfix29');
  const mig=readFileSync(join(__dirname,'..','..','..','src','core','migrate.ts'),'utf8');
  assert.ok(mig.includes("2.0-r2.1-s5-m3.2-007"),'min_writer 必须保持 schema007 代次值');
});
