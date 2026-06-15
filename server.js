// 슬랙 YouTube 에이전트 — @멘션/DM으로 자연어 명령 → Claude가 유튜브 도구 호출 → 답변
// Node 18+ (전역 fetch), 의존성: express
'use strict';
const express = require('express');
const crypto = require('crypto');

const PORT          = process.env.PORT || 3000;
const YT_KEY        = process.env.YOUTUBE_API_KEY;
const SIGNING       = process.env.SLACK_SIGNING_SECRET;
const BOT_TOKEN     = process.env.SLACK_BOT_TOKEN;
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;
const MODEL         = process.env.CLAUDE_MODEL || 'claude-sonnet-4-6';
const REGION        = process.env.YT_REGION || 'KR';

['YOUTUBE_API_KEY','SLACK_SIGNING_SECRET','SLACK_BOT_TOKEN','ANTHROPIC_API_KEY']
  .forEach(k => { if (!process.env[k]) console.warn('[warn] ' + k + ' 미설정'); });

let BOT_USER_ID = null;
const seenEvents = new Map(); // event_id -> ts (중복 처리 방지)

const app = express();
app.use('/slack/events',  express.json({ verify: (req,_r,buf)=>{ req.rawBody = buf; } }));
app.use('/slack/youtube', express.urlencoded({ extended:true, verify: (req,_r,buf)=>{ req.rawBody = buf; } }));

// ---- 슬랙 서명 검증 ----
function verifySlack(req, res, next) {
  try {
    const ts  = req.headers['x-slack-request-timestamp'];
    const sig = req.headers['x-slack-signature'];
    if (!ts || !sig || !req.rawBody) return res.status(400).send('bad request');
    if (Math.abs(Date.now()/1000 - Number(ts)) > 300) return res.status(400).send('stale');
    const base = 'v0:' + ts + ':' + req.rawBody.toString('utf8');
    const mine = 'v0=' + crypto.createHmac('sha256', SIGNING).update(base).digest('hex');
    const a = Buffer.from(mine), b = Buffer.from(String(sig));
    if (a.length !== b.length || !crypto.timingSafeEqual(a,b)) return res.status(401).send('bad signature');
    next();
  } catch (e) { res.status(400).send('verify error'); }
}

// ---- 포맷 helpers ----
function num(n){ n=Number(n)||0;
  if(n>=1e8) return (n/1e8).toFixed(n>=1e9?0:1)+'억';
  if(n>=1e4) return (n/1e4).toFixed(n>=1e5?0:1)+'만';
  return n.toLocaleString('ko-KR'); }
function durOf(iso){ if(!iso) return ''; const m=iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/); if(!m) return '';
  const h=+(m[1]||0),mi=+(m[2]||0),s=+(m[3]||0),p=x=>String(x).padStart(2,'0');
  return h?`${h}:${p(mi)}:${p(s)}`:`${mi}:${p(s)}`; }
function engOf(v){ const view=+v.viewCount||0; if(!view) return 0; return (((+v.likeCount||0)+(+v.commentCount||0))/view*100); }
function parseVideoId(s){ s=(s||'').trim(); let m=s.match(/(?:v=|youtu\.be\/|embed\/|shorts\/)([\w-]{11})/); if(m) return m[1]; if(/^[\w-]{11}$/.test(s)) return s; return null; }
function parseChannelId(s){ s=(s||'').trim(); let m=s.match(/channel\/(UC[\w-]{22})/); if(m) return m[1]; if(/^UC[\w-]{22}$/.test(s)) return s; return null; }
function parseHandle(s){ s=(s||'').trim(); let m=s.match(/@([A-Za-z0-9._-]+)/); if(m) return '@'+m[1]; return null; }

// ---- YouTube API ----
async function ytGet(path, params){
  const u=new URL('https://www.googleapis.com/youtube/v3/'+path);
  u.searchParams.set('key', YT_KEY);
  for(const k in params){ if(params[k]!=null && params[k]!=='') u.searchParams.set(k, params[k]); }
  const r=await fetch(u.toString()); const j=await r.json();
  if(!r.ok||j.error){ const e=new Error((j.error&&j.error.message)||('HTTP '+r.status));
    e.reason=(j.error&&j.error.errors&&j.error.errors[0]&&j.error.errors[0].reason)||''; throw e; }
  return j;
}
function compactVideo(it){ const sn=it.snippet||{},st=it.statistics||{},cd=it.contentDetails||{};
  const id=(typeof it.id==='object')?it.id.videoId:it.id;
  const v={ videoId:id, title:sn.title, channel:sn.channelTitle, channelId:sn.channelId,
    published:(sn.publishedAt||'').slice(0,10), duration:durOf(cd.duration),
    viewCount:+st.viewCount||0, likeCount:+st.likeCount||0, commentCount:+st.commentCount||0 };
  v.engagementPct=+engOf(v).toFixed(2); v.url='https://youtu.be/'+id; return v; }
async function videosByIds(ids){ if(!ids.length) return [];
  const out=[]; for(let i=0;i<ids.length;i+=50){ const c=ids.slice(i,i+50);
    const j=await ytGet('videos',{part:'snippet,statistics,contentDetails',id:c.join(',')});
    (j.items||[]).forEach(it=>out.push(compactVideo(it))); } return out; }
async function searchVideos(query, max, order, region){
  const s=await ytGet('search',{part:'snippet',q:query,type:'video',maxResults:Math.min(Math.max(max||8,1),15),order:order||'relevance',regionCode:region||REGION});
  const ids=(s.items||[]).map(it=>it.id.videoId).filter(Boolean); return videosByIds(ids); }
async function resolveChannelId(input){
  const cid=parseChannelId(input); if(cid) return cid;
  const handle=parseHandle(input);
  if(handle){ const j=await ytGet('channels',{part:'id',forHandle:handle}); if(j.items&&j.items[0]) return j.items[0].id; }
  const s=await ytGet('search',{part:'snippet',q:input,type:'channel',maxResults:1,regionCode:REGION});
  if(s.items&&s.items[0]) return s.items[0].id.channelId; return null; }
async function channelInfo(input){
  const id=await resolveChannelId(input); if(!id) return {error:'채널을 찾지 못했습니다: '+input};
  const j=await ytGet('channels',{part:'snippet,statistics',id}); const it=(j.items||[])[0];
  if(!it) return {error:'채널 정보를 찾지 못했습니다.'};
  const sn=it.snippet||{},st=it.statistics||{};
  const info={ channelId:id, title:sn.title, customUrl:sn.customUrl, country:sn.country,
    created:(sn.publishedAt||'').slice(0,10), subscribers:+st.subscriberCount||0,
    totalViews:+st.viewCount||0, videoCount:+st.videoCount||0,
    avgViewsPerVideo: st.videoCount? Math.round((+st.viewCount)/(+st.videoCount)):0,
    url:'https://www.youtube.com/channel/'+id };
  try{ const sr=await ytGet('search',{part:'snippet',channelId:id,type:'video',order:'viewCount',maxResults:5});
    const ids=(sr.items||[]).map(x=>x.id.videoId).filter(Boolean); info.topVideos=await videosByIds(ids);
  }catch(e){ info.topVideosError=e.reason||e.message; }
  return info; }
async function trending(region, category){
  let categoryId=null;
  if(category){ if(/^\d+$/.test(String(category))) categoryId=category;
    else { try{ const c=await ytGet('videoCategories',{part:'snippet',regionCode:region||REGION});
      const hit=(c.items||[]).find(x=>x.snippet&&x.snippet.title.toLowerCase().includes(String(category).toLowerCase())); if(hit) categoryId=hit.id; }catch(e){} } }
  const j=await ytGet('videos',{part:'snippet,statistics,contentDetails',chart:'mostPopular',regionCode:region||REGION,videoCategoryId:categoryId,maxResults:10});
  return (j.items||[]).map(compactVideo); }

// ---- Claude 도구 정의 ----
const TOOLS=[
  { name:'search_videos', description:'유튜브에서 키워드로 영상을 검색한다. 조회수·좋아요·댓글·참여율 통계를 포함해 반환.',
    input_schema:{type:'object',properties:{
      query:{type:'string',description:'검색어'},
      order:{type:'string',enum:['relevance','viewCount','date','rating'],description:'정렬(기본 relevance)'},
      max_results:{type:'integer',description:'개수 1-15(기본 8)'},
      region:{type:'string',description:'ISO 국가코드(기본 KR)'} }, required:['query']} },
  { name:'video_details', description:'특정 영상의 상세 통계를 가져온다.',
    input_schema:{type:'object',properties:{ video:{type:'string',description:'영상 URL 또는 11자리 ID'} }, required:['video']} },
  { name:'channel_info', description:'채널의 구독자·총조회수·영상수·인기영상 Top5를 가져온다.',
    input_schema:{type:'object',properties:{ channel:{type:'string',description:'채널명, @핸들, 채널 ID(UC...), 또는 URL'} }, required:['channel']} },
  { name:'trending', description:'지역(및 카테고리)별 인기 급상승 영상 Top10.',
    input_schema:{type:'object',properties:{ region:{type:'string',description:'국가코드(기본 KR)'}, category:{type:'string',description:'카테고리명 또는 ID(선택)'} }} }
];
async function executeTool(name, input){
  if(name==='search_videos') return { videos: await searchVideos(input.query, input.max_results, input.order, input.region) };
  if(name==='video_details'){ const id=parseVideoId(input.video); if(!id) return {error:'영상 ID를 인식하지 못함'}; const v=await videosByIds([id]); return v[0]||{error:'영상을 찾지 못함'}; }
  if(name==='channel_info') return await channelInfo(input.channel);
  if(name==='trending') return { videos: await trending(input.region, input.category) };
  return { error:'알 수 없는 도구: '+name };
}

// ---- Claude 호출 (tool-use 루프) ----
function systemPrompt(){
  const today=new Date().toISOString().slice(0,10);
  return [
    '너는 슬랙에서 동작하는 유튜브 리서치 어시스턴트다. 오늘은 '+today+', 기본 지역은 '+REGION+'.',
    '사용자의 한국어 요청을 이해하고, 반드시 제공된 도구로 실제 데이터를 가져와 답한다. 통계 수치를 절대 지어내지 마라.',
    '답변은 슬랙용으로 간결하게. 영상은 슬랙 링크형식 <URL|제목>으로 표기하고, 핵심 지표(조회수·참여율·업로드일)를 한 줄로 요약.',
    '목록은 최대 5~8개. 필요하면 한두 문장 인사이트나 추천을 덧붙인다. 표 대신 짧은 불릿/줄바꿈을 쓴다.',
    '조회수·구독자는 만/억 단위로 읽기 쉽게 표기. 데이터를 못 가져오면 이유를 솔직히 말한다.'
  ].join(' ');
}
async function anthropic(messages){
  const r=await fetch('https://api.anthropic.com/v1/messages',{ method:'POST',
    headers:{ 'content-type':'application/json','x-api-key':ANTHROPIC_KEY,'anthropic-version':'2023-06-01' },
    body:JSON.stringify({ model:MODEL, max_tokens:1500, system:systemPrompt(), tools:TOOLS, messages }) });
  const j=await r.json();
  if(!r.ok){ throw new Error('Claude API 오류: '+((j.error&&j.error.message)||r.status)); }
  return j;
}
async function runAgent(userText){
  const messages=[{ role:'user', content:userText }];
  for(let step=0; step<6; step++){
    const resp=await anthropic(messages);
    if(resp.stop_reason==='tool_use'){
      messages.push({ role:'assistant', content:resp.content });
      const results=[];
      for(const block of resp.content){
        if(block.type==='tool_use'){
          let out; try{ out=await executeTool(block.name, block.input||{}); }
          catch(e){ out={ error:(e.reason==='quotaExceeded'?'YouTube 할당량 소진(자정 리셋)':e.message) }; }
          let payload=JSON.stringify(out); if(payload.length>14000) payload=payload.slice(0,14000);
          results.push({ type:'tool_result', tool_use_id:block.id, content:payload });
        }
      }
      messages.push({ role:'user', content:results });
      continue;
    }
    const text=(resp.content||[]).filter(b=>b.type==='text').map(b=>b.text).join('\n').trim();
    return text || '요청을 처리했지만 표시할 내용이 없어요.';
  }
  return '요청이 복잡해서 정리하지 못했어요. 조금 더 구체적으로 물어봐 주세요.';
}

// ---- Slack ----
async function slackPost(channel, text, thread_ts){
  try{
    const body={ channel, text:(text||'').slice(0,3800), mrkdwn:true, unfurl_links:false, unfurl_media:false };
    if(thread_ts) body.thread_ts=thread_ts;
    const r=await fetch('https://slack.com/api/chat.postMessage',{ method:'POST',
      headers:{ 'content-type':'application/json; charset=utf-8','authorization':'Bearer '+BOT_TOKEN }, body:JSON.stringify(body) });
    const j=await r.json(); if(!j.ok) console.error('slack post 실패:', j.error);
  }catch(e){ console.error('slack post 예외:', e.message); }
}
async function initBot(){
  try{ const r=await fetch('https://slack.com/api/auth.test',{ method:'POST', headers:{ authorization:'Bearer '+BOT_TOKEN } });
    const j=await r.json(); if(j.ok){ BOT_USER_ID=j.user_id; console.log('bot user id:', BOT_USER_ID); } else console.warn('auth.test 실패:', j.error);
  }catch(e){ console.warn('auth.test 예외:', e.message); }
}
function dedupe(id){ if(!id) return false; const now=Date.now();
  for(const [k,t] of seenEvents){ if(now-t>600000) seenEvents.delete(k); }
  if(seenEvents.has(id)) return true; seenEvents.set(id, now); return false; }

// ---- 이벤트 핸들러 ----
app.post('/slack/events', verifySlack, async (req, res) => {
  const b=req.body||{};
  if(b.type==='url_verification') return res.status(200).send(b.challenge);
  res.status(200).send(''); // 3초 내 즉시 ack
  try{
    if(b.type!=='event_callback') return;
    if(req.headers['x-slack-retry-num']) return;     // 재시도는 무시
    if(dedupe(b.event_id)) return;
    const ev=b.event||{};
    if(ev.bot_id || ev.subtype) return;              // 봇/수정 메시지 무시
    if(ev.user && ev.user===BOT_USER_ID) return;
    const isMention = ev.type==='app_mention';
    const isDM = ev.type==='message' && ev.channel_type==='im';
    if(!isMention && !isDM) return;
    let text=(ev.text||'');
    if(BOT_USER_ID) text=text.replace(new RegExp('<@'+BOT_USER_ID+'>','g'),'').trim();
    const thread = isMention ? (ev.thread_ts||ev.ts) : undefined;
    if(!text){ await slackPost(ev.channel, '무엇을 도와드릴까요? 예) "브이로그 카메라 영상 인기순 5개", "○○채널 분석해줘", "오늘 게임 카테고리 트렌드"', thread); return; }
    const answer=await runAgent(text);
    await slackPost(ev.channel, answer, thread);
  }catch(e){ console.error('event 처리 오류:', e.message); }
});

// ---- (옵션) 슬래시 명령어도 함께 지원 ----
app.post('/slack/youtube', verifySlack, async (req, res) => {
  const text=(req.body.text||'').trim();
  if(!text) return res.json({ response_type:'ephemeral', text:'사용법: `/youtube 검색어`' });
  res.json({ response_type:'ephemeral', text:`🔎 "${text}" 처리 중…` });
  try{ const answer=await runAgent(text);
    await fetch(req.body.response_url,{ method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({ response_type:'in_channel', text:answer }) });
  }catch(e){ try{ await fetch(req.body.response_url,{ method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({ response_type:'ephemeral', text:'오류: '+e.message }) }); }catch(_){} }
});

app.get('/', (_q,res)=>res.send('YouTube Slack agent is running.'));
app.get('/health', (_q,res)=>res.json({ ok:true }));
app.listen(PORT, ()=>{ console.log('agent listening on :'+PORT); initBot(); });
