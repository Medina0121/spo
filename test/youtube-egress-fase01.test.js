import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { createYoutubeEgressManager, YOUTUBE_EGRESS_LIMITED } from "../src/utils/youtubeEgress.js";
import { buildCapabilities } from "../server/lib/apiV2.js";
import { createJobStore } from "../server/lib/jobStore.js";

test("egress directo+WARP: circuito por salida, jitter y persistencia", () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"spo-egress-")); const statePath=path.join(dir,"state.json");
  let now=Date.parse("2026-12-25T12:00:00Z");
  const m=createYoutubeEgressManager({statePath,proxyUrl:"socks5h://127.0.0.1:40000",cooldownMs:1800000,minIntervalMs:0,budgetPerHour:2,now:()=>now,random:()=>0.5});
  assert.deepEqual(m.list().map(e=>e.id),["direct","warp"]);
  assert.equal(m.acquire().id,"direct"); m.recordLimited("direct");
  assert.equal(m.acquire().id,"warp"); // otra salida sana sigue
  const limited=m.recordLimited("warp");
  assert.ok(Date.parse(limited.nextAttemptAt)>now+1800000); // jitter
  assert.throws(()=>m.acquire(),(e)=>e.code===YOUTUBE_EGRESS_LIMITED&&Boolean(e.nextAttemptAt)&&Boolean(e.egressId));
  const m2=createYoutubeEgressManager({statePath,proxyUrl:"socks5h://127.0.0.1:40000",now:()=>now,random:()=>0});
  assert.equal(m2.status().open,true); assert.equal(m2.list().length,2);
});
test("capabilities contrato SPlay egresses sin proxy crudo",()=>{
 const c=buildCapabilities({youtubeBotCheck:{open:true,cooldownMs:1,retryAfterSec:2,nextAttemptAt:"2026-12-25T13:00:00Z",egresses:[{id:"direct",kind:"direct",state:"limited",nextAttemptAt:"2026-12-25T13:00:00Z",poAvailable:true,proxyConfigured:false},{id:"warp",kind:"warp",state:"ready",nextAttemptAt:null,poAvailable:true,proxyConfigured:true}]},youtubePoToken:{available:true},youtubeProxy:{configured:true}});
 assert.equal(c.youtube.egresses[1].id,"warp"); assert.equal(c.youtube.botCheck.reasonCode,YOUTUBE_EGRESS_LIMITED);
 assert.ok(!JSON.stringify(c.youtube.egresses).includes("127.0.0.1"));
});
test("job waiting_window sobrevive reinicio y resume mínimo no sale",()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"spo-jobs-")); const s=createJobStore(dir);
 const j=s.create("https://open.spotify.com/playlist/x",{apiVersion:2,clientOperationId:"op1",operation:{kind:"repair"}});
 s.attachRequest(j.id,{kind:"repair",knownTracks:[{songId:"a",state:"missing",secret:"no"}],actions:[{songId:"a",type:"download-missing"}]});
 s.update(j.id,{status:"waiting_window",nextAttemptAt:new Date(Date.now()+60000).toISOString(),egressId:"warp",errorCode:YOUTUBE_EGRESS_LIMITED,attempt:1});
 const s2=createJobStore(dir); const got=s2.get(j.id);
 assert.equal(got.status,"waiting_window"); assert.equal(got.egressId,"warp"); assert.equal(got._resumeRequest,undefined);
 assert.deepEqual(s2.peekRequest(j.id).actions,[{songId:"a",type:"download-missing"}]);
});
