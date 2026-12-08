import {chromium} from "playwright-core";
import assert from "node:assert/strict";
const b=await chromium.launch({channel:"chrome",headless:true});
try{
 for(const width of [1440,390,768,320]){
 const p=await b.newPage({viewport:{width,height:width===1440?940:844},reducedMotion:"reduce",locale:"zh-CN"});
 const errors=[];p.on("pageerror",e=>errors.push(e.message));
 const u=process.argv[2]; const r=await p.goto(u,{waitUntil:'networkidle'});assert.equal(r.status(),200);
 await p.waitForSelector('.p-hero');await p.screenshot({path:'.tools/pond-'+width+'.png'});
 assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 for(const q of ['.p-turn button:last-of-type','.p-turn button:first-of-type','.p-note','.p-dialog .p-quiet','.p-close','.p-phone','.p-close','.p-care summary'])await p.locator(q).first().click({timeout:4500});
 assert.equal(await p.locator('.p-care details[open]').count(),1);
 await p.evaluate(async()=>Promise.all([...document.images].map(async i=>{try{await i.decode()}catch{throw Error(i.src)}})));
 assert.ok(await p.evaluate(()=>[...document.images].every(i=>i.naturalWidth>0)));
 await p.locator('.p-intro .p-go').click();await p.waitForSelector('#whereLine',{state:'attached',timeout:6000});console.log(width,p.url(),await p.title(),errors);assert.deepEqual(errors,[]);await p.close();
 }
}finally{await b.close()}
