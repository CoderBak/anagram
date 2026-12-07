// Full-viewer check with the user's local-engine grant in a temporary Firefox profile.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdirSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {launchFirefox, until} from "./firefox-harness.mjs";
import {shippingWithNative} from "./test-build.mjs";
import {TEST_PDF, LOCKED_PDF, PDF_PASSWORD} from "./pdf-fixture.mjs";
const ROOT=join(dirname(fileURLToPath(import.meta.url)),"..");
const artifacts=join(ROOT,"test-results/pdf-viewer");mkdirSync(artifacts,{recursive:true});

const {browser,extUrl,fixture,firefox}=await launchFirefox({extDir:shippingWithNative("firefox-mv2")});
const page=await browser.newPage();const external=[],errors=[];
page.on("request",(r)=>{if(/^https?:/.test(r.url()))external.push(r.url());});
page.on("pageerror",(e)=>errors.push(e.message));
// Firefox BiDi rejects privileged input.setFiles/performActions. Exercise the real
// input change handler with a File/DataTransfer; OS picker interaction is not automated.
const choose=(name,bytes)=>page.evaluate((name,data)=>{
  const files=new DataTransfer();files.items.add(new File([Uint8Array.from(data)],name,{type:"application/pdf"}));
  const input=document.getElementById("file");input.files=files.files;input.dispatchEvent(new Event("change",{bubbles:true}));
},name,[...bytes]);
const click=(id)=>page.evaluate(id=>document.getElementById(id).click(),id);
const fill=(id,value)=>page.evaluate((id,value)=>{const el=document.getElementById(id);el.value=value;el.dispatchEvent(new Event("input",{bubbles:true}));},id,value);
const ready=()=>until(page,()=>!!window.PDFViewerApplication?.pdfDocument && document.querySelectorAll("#viewer .textLayer span").length>5,{timeout:20000});
const chipped=()=>until(page,()=>[...document.querySelectorAll('.anagramPdfChips [data-anagram="host"]')].some(el=>el.shadowRoot?.querySelector(".pill.scored")),{timeout:15000});
try{
  // An older Firefox's BiDi has no emulation.setNetworkConditions; the request log below still holds.
  const offline=await page.setOfflineMode(true).then(()=>true,()=>false);
  void page.goto(extUrl("reader.html?file=https://must-not-load.invalid/secret.pdf"),{timeout:1000}).catch(()=>{});
  await until(page,()=>!!document.querySelector("#drop:not([hidden])"));
  await choose("offline.pdf",TEST_PDF);await ready();
  const oldOrigin=await page.evaluate(()=>{ const origin=performance.timeOrigin; setTimeout(()=>location.reload(),0); return origin; });
  await until(page,origin=>performance.timeOrigin!==origin,{arg:oldOrigin});await ready();
  assert.equal(await page.evaluate(()=>PDFViewerApplication._docFilename),"offline.pdf");
  const features=await page.evaluate(()=>({pages:PDFViewerApplication.pdfDocument.numPages,
    find:!!PDFViewerApplication.findController,outline:!!PDFViewerApplication.pdfOutlineViewer,
    thumbnails:!!PDFViewerApplication.viewsManager,print:PDFViewerApplication.supportsPrinting,
    scripting:PDFViewerApplicationOptions.get("enableScripting"),url:PDFViewerApplicationOptions.get("defaultUrl")}));
  assert.deepEqual(features,{pages:2,find:true,outline:true,thumbnails:true,print:true,scripting:false,url:""});
  await chipped();
  const bytes=await page.evaluate(async()=>[...await PDFViewerApplication.pdfDocument.getData()]);
  const hash=(bytes)=>createHash("sha256").update(bytes).digest("hex");assert.equal(hash(Buffer.from(bytes)),hash(TEST_PDF));
  await click("viewFindButton");await fill("findInput","paragraph");await click("findHighlightAll");
  await until(page,()=>document.querySelectorAll(".textLayer .highlight").length>0);
  await chipped();
  await page.evaluate(()=>{const select=document.getElementById("scaleSelect");select.value="1.5";select.dispatchEvent(new Event("change",{bubbles:true}));});
  await until(page,()=>PDFViewerApplication.pdfViewer.currentScale===1.5);
  await click("secondaryToolbarToggleButton");await click("pageRotateCw");
  await until(page,()=>PDFViewerApplication.pdfViewer.pagesRotation===90);
  await page.screenshot({path:join(artifacts,"firefox-viewer.png")}).catch(()=>{});
  await choose("password.pdf",LOCKED_PDF);await until(page,()=>!!document.querySelector("#passwordDialog[open]"));
  await fill("password",PDF_PASSWORD);await click("passwordSubmit");await ready();
  fixture.close();await choose("offline.pdf",TEST_PDF);
  // The previous document remains readable while the new file is checked.
  await until(page,()=>PDFViewerApplication._docFilename==="offline.pdf" && PDFViewerApplication.pdfDocument?.numPages===2);
  await ready();
  assert.equal(await page.evaluate(()=>PDFViewerApplication.pdfDocument.numPages),2);
  assert.equal(await page.evaluate(async()=>{try{await PDFViewerApplication.open({url:"https://must-not-load.invalid/x.pdf"});return false;}catch{return true;}}),true);
  assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
  console.log(`PASS Firefox ${firefox.version}: ${offline?"offline ":""}full viewer/File input handler/controllers/search/zoom/rotation/password/engine-down/source hash/no external requests`);
}catch(error){await page.screenshot({path:join(artifacts,"firefox-failure.png")}).catch(()=>{});console.error({errors,external,notice:await page.$eval("#notice",el=>el.textContent).catch(()=>null)});throw error;}
finally{await browser.close();}
