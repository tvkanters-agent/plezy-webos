import {test} from 'node:test';
import assert from 'node:assert/strict';
import {beginSimklLink, pollSimklLink, parseSession, validSession, scrobblePayload,
  simklMovieIds, progressPercent, SimklTracker, SIMKL_CLIENT_ID} from '../src/simkl.js';

const token = (value='simkl_at_example') => ({
  access_token:value,refresh_token:'simkl_rt_test',expires_in:3600,scope:'media:read media:write'
});
function respond(body, status=200) { return new Response(JSON.stringify(body),{status}); }
function mock(fn) {const original=globalThis.fetch;globalThis.fetch=fn;return()=>{globalThis.fetch=original;};}
function saved(overrides={}) {return {...parseSession(token()),...overrides};}
const movie={type:'movie',title:'Test film',raw:{title:'Test film',year:2024,
  Guid:[{id:'imdb://tt1234567'},{id:'tmdb://9988'},{id:'tvdb://bad'},{id:'bad://123'}]}};
test('Simkl V2 device link requests write access and polls using JSON',async()=>{
  const calls=[];const restore=mock(async(url,opts)=>{
    calls.push({url:new URL(url),opts});
    return respond(calls.length===1?{device_code:'device',user_code:'ABCD-EFGH',
      verification_uri:'https://simkl.com/device',expires_in:900,interval:5}:token());
  });
  try{
    const code=await beginSimklLink();
    const result=await pollSimklLink(code);
    assert.equal(code.user_code,'ABCD-EFGH');
    assert.equal(result.session.accessToken,'simkl_at_example');
    assert.equal(calls[0].url.pathname,'/oauth2/device');
    assert.equal(JSON.parse(calls[0].opts.body).scope,'media:read media:write');
    assert.equal(calls[1].url.pathname,'/oauth2/token');
    assert.equal(JSON.parse(calls[1].opts.body).grant_type,'urn:ietf:params:oauth:grant-type:device_code');
    assert.equal(JSON.parse(calls[1].opts.body).device_code,'device');
    assert.equal(calls[0].url.search,'', 'OAuth requests must not carry API identity URL parameters');
    assert.equal(calls[1].url.search,'', 'OAuth token polls also use the bare OAuth URL');
    assert.equal(JSON.parse(calls[0].opts.body).client_id,SIMKL_CLIENT_ID);
    assert.equal(JSON.parse(calls[1].opts.body).client_id,SIMKL_CLIENT_ID);
    assert.equal(calls[0].opts.headers['Content-Type'],'application/json');
    assert.equal(calls[1].opts.headers['Content-Type'],'application/json');
    // Match upstream SimklConstants.oauthHeaders: OAuth grants have no API key header.
    assert.equal(calls[0].opts.headers['simkl-api-key'],undefined);
    assert.equal(calls[1].opts.headers['simkl-api-key'],undefined);
  }finally{restore();}
});
test('Simkl device flow treats pending and slow down as nonterminal but rejects read-only tokens',async()=>{
  let count=0;
  const restore=mock(async()=>{
    count++;
    if(count===1)return respond({error:'authorization_pending'},400);
    if(count===2)return respond({error:'slow_down'},400);
    return respond({...token(),scope:'media:read'});
  });
  try{
    assert.equal((await pollSimklLink({device_code:'test'})).pending,true);
    assert.equal((await pollSimklLink({device_code:'test'})).slowDown,true);
    await assert.rejects(pollSimklLink({device_code:'test'}),/writable session/);
  }finally{restore();}
});
test('Simkl normalizes Plex external GUIDs and builds series-level episode IDs',()=>{
  assert.deepEqual(simklMovieIds(movie.raw),{imdb:'tt1234567',tmdb:9988});
  assert.deepEqual(scrobblePayload(movie),{movie:{ids:{imdb:'tt1234567',tmdb:9988}}});
  const episode={type:'episode',raw:{index:3,parentIndex:2,grandparentTitle:'Series Name',
    Guid:[{id:'tmdb://9999'}]}};
  const show={raw:{title:'Series Name',year:2020,Guid:[{id:'tvdb://321'}]}};
  assert.deepEqual(scrobblePayload(episode,show),{show:{ids:{tvdb:321}},
    episode:{season:2,number:3}});
  assert.equal(scrobblePayload({type:'show',raw:{}}),null);
  assert.equal(scrobblePayload({type:'episode',raw:{index:2,parentIndex:null}}),null);
  assert.equal(progressPercent(90,100),90);
  assert.equal(progressPercent(110,100),100);
  assert.equal(progressPercent(5,0),null);
  assert.equal(progressPercent(1,100,true),100);
});
test('Simkl scrobbles only real play/pause/stop events, paced and without heartbeats',async()=>{
  const calls=[],session=saved();
  const restore=mock(async(url,opts)=>{calls.push({url:new URL(url),opts});return respond({action:'start'});});
  try{
    const tracker=new SimklTracker(()=>session,()=>{});
    const play=tracker.createPlayback({server:{kind:'plex'}},movie);
    await play.event('start',10,100);
    await play.event('start',20,100);
    await play.event('pause',55,100);
    await play.event('stop',96,100,true);
    await play.event('stop',96,100,true);
    // Simkl-only configuration must not fetch the Fribb mapping at all.
    assert.ok(calls.every(c=>c.url.hostname==='api.simkl.com'));
    const scrobbles = calls.filter(c=>c.url.hostname==='api.simkl.com');
    assert.deepEqual(scrobbles.map(c=>c.url.pathname),['/scrobble/start','/scrobble/pause','/scrobble/stop']);
    assert.deepEqual(scrobbles.map(c=>JSON.parse(c.opts.body).progress),[10,55,100]);
    assert.ok(scrobbles.every(c=>c.opts.headers.Authorization==='Bearer '+session.accessToken));
    assert.equal(tracker.createPlayback({server:{kind:'jellyfin'}},movie),null);
  }finally{restore();}
});
test('Simkl expires and refreshes tokens before sending scrobbles',async()=>{
  const calls=[];let session=saved({expiresAt:Date.now()+1000});
  const restore=mock(async(url,opts)=>{
    calls.push({path:new URL(url).pathname,opts});
    return new URL(url).pathname==='/oauth2/token'?respond({...token('simkl_at_new'),refresh_token:'simkl_rt_new'}):respond({action:'start'});
  });
  try{
    const tracker=new SimklTracker(()=>session,newSession=>{session=newSession;});
    await tracker.createPlayback({server:{kind:'plex'}},movie).event('start',0,100);
    assert.deepEqual(calls.map(c=>c.path),['/oauth2/token','/scrobble/start']);
    assert.equal(JSON.parse(calls[0].opts.body).grant_type,'refresh_token');
    assert.equal(calls[1].opts.headers.Authorization,'Bearer simkl_at_new');
    assert.equal(session.refreshToken,'simkl_rt_new');
  }finally{restore();}
});
test('Simkl invalid refresh disables tracking without exposing the token',async()=>{
  let session=saved({expiresAt:0}),error;
  const restore=mock(async()=>respond({error:'invalid_grant'},400));
  try{
    const tracker=new SimklTracker(()=>session,newSession=>{session=newSession;},message=>{error=message;});
    await tracker.createPlayback({server:{kind:'plex'}},movie).event('start',0,100);
    assert.equal(session,null);
    assert.match(error,/HTTP 400/);
    assert.ok(!error.includes('simkl_rt_test'));
  }finally{restore();}
});
test('Simkl duplicate stop is accepted and a never-started item is ignored',async()=>{
  const calls=[],session=saved();
  const restore=mock(async(url,opts)=>{calls.push(new URL(url).pathname);return respond({error:'already watched'},409);});
  try{
    const tracker=new SimklTracker(()=>session,()=>{});
    await tracker.createPlayback({server:{kind:'plex'}},movie).event('stop',50,100);
    assert.equal(calls.length,0);
    const playback=tracker.createPlayback({server:{kind:'plex'}},movie);
    await playback.event('start',0,100);
    await playback.event('stop',100,100,true);
    assert.deepEqual(calls,['/scrobble/start','/scrobble/stop']);
  }finally{restore();}
});

test('Simkl manual watched and unwatched changes use movie/episode history endpoints',async()=>{
  const calls=[];const session=saved();
  const restore=mock(async(url,opts)=>{calls.push({path:new URL(url).pathname,body:JSON.parse(opts.body)});return respond({});});
  try{
    const tracker=new SimklTracker(()=>session,()=>{});
    const api={server:{kind:'plex'},fetchExternalIds:async()=>({tvdb:135})};
    await tracker.markWatched(api,movie,true);
    await tracker.markWatched(api,{type:'episode',raw:{
      parentIndex:1,index:2,grandparentRatingKey:'show',grandparentTitle:'Show'}},false);
    assert.equal(calls[0].path,'/sync/history');
    assert.equal(calls[0].body.movies[0].ids.imdb,'tt1234567');
    assert.equal(calls[1].path,'/sync/history/remove');
    assert.equal(calls[1].body.shows[0].ids.tvdb,135);
    assert.equal(calls[1].body.shows[0].seasons[0].number,1);
    assert.equal(calls[1].body.shows[0].seasons[0].episodes[0].number,2);
  }finally{restore();}
});

test('Simkl never sends an old account playback after disconnect and relink',async()=>{
  const calls=[];let session=saved();
  const restore=mock(async(url,opts)=>{calls.push(new URL(url).pathname);return respond({});});
  try{
    let finish;const blocker=new Promise(resolve=>{finish=resolve;});
    const api={server:{kind:'plex'},fetchExternalIds:()=>blocker};
    const item={type:'episode',raw:{index:1,parentIndex:1,grandparentRatingKey:'show',grandparentTitle:'A'}};
    const tracker=new SimklTracker(()=>session,newSession=>{session=newSession;});
    const playback=tracker.createPlayback(api,item);
    const first=playback.event('start',10,100);
    tracker.reset();
    session=saved({accessToken:'simkl_at_second'});
    finish({tvdb:23});
    await first;
    assert.deepEqual(calls,[]);
  }finally{restore();}
});

test('Simkl refresh cannot restore a disconnected or relinked account',async()=>{
  let session=saved({expiresAt:0});
  let finish;
  const original=session;
  const restore=mock(async()=>new Promise(resolve=>{finish=resolve;}));
  try{
    const tracker=new SimklTracker(()=>session,next=>{session=next;});
    const refreshing=tracker.refresh().catch(e=>e.message);
    await new Promise(resolve=>setTimeout(resolve,0));
    tracker.reset();
    session=saved({accessToken:'simkl_at_new_account'});
    finish(respond(token('simkl_at_old_account')));
    const result=await refreshing;
    assert.match(result,/account changed/);
    assert.equal(session.accessToken,'simkl_at_new_account');
    assert.notEqual(session.accessToken,original.accessToken);
  }finally{restore();}
});

test('Simkl preserves failed final stops across reload and retries on the next user event',async()=>{
  let session=saved(),failStop=true;const calls=[];
  const restore=mock(async(url,opts)=>{
    const path=new URL(url).pathname;calls.push(path);
    return respond({},path==='/scrobble/stop'&&failStop?503:200);
  });
  try{
    let tracker=new SimklTracker(()=>session,value=>{session=value;});
    const playing=tracker.createPlayback({server:{kind:'plex'}},movie);
    await playing.event('start',0,100);tracker.lastWrite=0;
    await playing.event('stop',90,100);
    assert.equal(session.pendingStops.length,1);assert.equal(session.pendingStops[0].body.progress,90);
    failStop=false;
    tracker=new SimklTracker(()=>session,value=>{session=value;});
    // A different title can trigger delivery of this pending stop. The live
    // start must succeed BEFORE replaying the older stop.
    const other={type:'movie',raw:{Guid:[{id:'tmdb://999999'}]}};
    await tracker.createPlayback({server:{kind:'plex'}},other).event('start',0,100);
    assert.deepEqual(calls,['/scrobble/start','/scrobble/stop','/scrobble/start','/scrobble/stop']);
    assert.deepEqual(session.pendingStops,[]);
  }finally{restore();}
});
test('Simkl unknown duration does not suppress a later valid start',async()=>{
  let session=saved();const calls=[];
  const restore=mock(async(url)=>{calls.push(new URL(url).pathname);return respond({});});
  try{const tracker=new SimklTracker(()=>session,value=>{session=value;});const play=tracker.createPlayback({server:{kind:'plex'}},movie);
    await play.event('start',0,0);await play.event('start',1,100);assert.deepEqual(calls,['/scrobble/start']);
  }finally{restore();}
});
test('Simkl daily quota keeps final stops without hammering the API',async()=>{
  let session=saved();let calls=0;
  const restore=mock(async()=>{calls++;return new Response(JSON.stringify({error:'user_limit_exceeded'}),{status:429,headers:{'Retry-After':'7200'}});});
  try{const tracker=new SimklTracker(()=>session,value=>{session=value;});const play=tracker.createPlayback({server:{kind:'plex'}},movie);
    await play.event('start',0,100);await play.event('stop',90,100);await tracker.retryPending();
    assert.equal(calls,1);assert.equal(session.pendingStops.length,1);assert.ok(tracker.holdUntil>Date.now()+7190000);
    const reloaded=new SimklTracker(()=>session,value=>{session=value;});await reloaded.retryPending();assert.equal(calls,1);
  }finally{restore();}
});
test('Simkl ignores a rate-limit response from a disconnected account',async()=>{
  let session=saved(),complete;
  const restore=mock(async()=>new Promise(resolve=>{complete=resolve;}));
  try{const tracker=new SimklTracker(()=>session,value=>{session=value;});const pending=tracker.scrobble('start',{movie:{ids:{tmdb:603}},progress:0});
    await new Promise(resolve=>setTimeout(resolve,0));tracker.reset();session=saved({accessToken:'simkl_at_other'});
    complete(respond({error:'user_limit_exceeded'},429));await pending;assert.equal(tracker.holdUntil,0);
  }finally{restore();}
});
test('Simkl manual unwatched action supersedes a saved stop for that title',async()=>{
  let session=saved({pendingStops:[{id:'old',body:{...scrobblePayload(movie),progress:90}}]});
  const calls=[];const restore=mock(async(url)=>{calls.push(new URL(url).pathname);return respond({});});
  try{const tracker=new SimklTracker(()=>session,value=>{session=value;});await tracker.markWatched({server:{kind:'plex'}},movie,false);
    assert.deepEqual(session.pendingStops,[]);assert.deepEqual(calls,['/sync/history/remove']);
  }finally{restore();}
});

test('Simkl HTTP 400 displays the structured OAuth reason without leaking secrets', async()=>{
  const restore=mock(async()=>respond({error:'invalid_request',error_description:
    'Missing device authorization parameter'},400));
  try {
    await assert.rejects(beginSimklLink(),/HTTP 400: invalid_request.*Missing device authorization parameter/);
  } finally {restore();}
  const secret='simkl_rt_' + 'a'.repeat(32);
  const restoreSecret=mock(async()=>respond({error:'invalid_request',message:
    'Rejected token ' + secret},400));
  try {
    await assert.rejects(beginSimklLink(),error=>{
      assert.match(error.message,/invalid_request/);
      assert.ok(!error.message.includes(secret));
      return true;
    });
  } finally {restoreSecret();}
});

test('Simkl fetches full Plex movie GUIDs when home hub omits external identifiers',async()=>{
  const restore=mock(async()=>respond({action:'start'}));
  try{
    const tracker=new SimklTracker(()=>saved(),()=>{});
    let detailCalls=0;
    const payload=await tracker.itemPayload({fetchExternalIds:async()=>{detailCalls++; return {imdb:'tt7654321'};}},
      {type:'movie',id:'movie1',title:'Film',raw:{title:'Film',guid:'plex://movie/xyz'}});
    assert.equal(detailCalls,1);
    assert.equal(payload.movie.ids.imdb,'tt7654321');
    assert.deepEqual(payload.movie,{ids:{imdb:'tt7654321'}});
  }finally{restore();}
});

test('Simkl matches upstream ID-only movie and episode request bodies',async()=>{
  const calls=[],session=saved();
  const restore=mock(async(url,options)=>{
    calls.push({path:new URL(url).pathname,body:JSON.parse(options.body)});
    return respond({});
  });
  try{
    const tracker=new SimklTracker(()=>session,()=>{});
    await tracker.scrobble('start',{...scrobblePayload(movie),progress:20.5});
    const episode={type:'episode',raw:{index:3,parentIndex:1,grandparentRatingKey:'show'}};
    const context=await tracker.itemPayload({fetchExternalIds:async()=>({tvdb:321})},episode);
    await tracker.scrobble('stop',{...context,progress:80});
    assert.deepEqual(calls.map(c=>c.path),['/scrobble/start','/scrobble/stop']);
    assert.deepEqual(calls[0].body,{progress:20.5,movie:{ids:{imdb:'tt1234567',tmdb:9988}}});
    assert.deepEqual(calls[1].body,{progress:80,show:{ids:{tvdb:321}},
      episode:{season:1,number:3}});
  } finally{restore();}
});
test('Simkl sends nothing for titles lacking external IDs, as upstream does',async()=>{
  const calls=[];
  const restore=mock(async(url)=>{calls.push(new URL(url).pathname);return respond({});});
  try {
    const tracker=new SimklTracker(()=>saved(),()=>{});
    const api={server:{kind:'plex'},fetchExternalIds:async()=>({})};
    const play=tracker.createPlayback(api,{id:'unknown',type:'movie',raw:{title:'Unresolved movie'}});
    await play.event('start',10,100);
    await play.event('stop',30,100);
    assert.deepEqual(calls,[]);
  }finally{restore();}
});
test('Simkl does not invent a title-search fallback after an upstream API 404',async()=>{
  const paths=[],session=saved();
  const restore=mock(async url=>{paths.push(new URL(url).pathname);return respond({error:'id_err'},404);});
  try{
    const tracker=new SimklTracker(()=>session,()=>{});
    await assert.rejects(tracker.scrobble('start',
      {movie:{ids:{imdb:'tt9876543'}},progress:12}),/HTTP 404/);
    assert.deepEqual(paths,['/scrobble/start']);
  }finally{restore();}
});

test('Simkl inherits upstream ExternalIds legacy Plex agent GUID matching',()=>{
 const examples=[
   ['com.plexapp.agents.imdb://tt29768334?lang=en',{imdb:'tt29768334'}],
   ['com.plexapp.agents.themoviedb://1241983',{tmdb:1241983}],
   ['com.plexapp.agents.thetvdb://315500?lang=en',{tvdb:315500}],
   ['com.plexapp.agents.hama://tvdb2-315500',{tvdb:315500}],
   ['com.plexapp.agents.hama://imdb-6455986',{imdb:'tt6455986'}],
   ['com.plexapp.agents.hama://tsdb-69346?lang=en',{tmdb:69346}]
 ];
 for(const [guid,expected] of examples)
   assert.deepEqual(simklMovieIds({guid}),expected,guid);
 for(const guid of ['plex://movie/abc','com.plexapp.agents.hama://anidb2-11905',
     'com.plexapp.agents.hama://tvdb10-315500',
     'com.plexapp.agents.themoviedb://1241983/extra'])
   assert.deepEqual(simklMovieIds({guid}),{},guid);
 assert.deepEqual(simklMovieIds({Guid:[{id:'tvdb://1'}],
   guid:'com.plexapp.agents.thetvdb://2'}),{tvdb:1},
   'modern Plex Guid takes precedence over legacy scalar');
});

test('Simkl never substitutes title/year for a missing movie or show identity',()=>{
  assert.equal(scrobblePayload({type:'movie',raw:{title:'Film',year:2025}}),null);
  assert.equal(scrobblePayload({type:'episode',raw:{parentIndex:4,index:8,
    grandparentTitle:'Show',Guid:[{id:'tvdb://999'}]}}),null);
});

test('a persisted title-only stop cannot poison fresh movie tracking after upgrade',async()=>{
  let session=saved({pendingStops:[{id:'old',body:{progress:81,
    movie:{ids:{},title:'Old unmatched title',year:2024}}}]});
  const calls=[], errors=[];
  const restore=mock(async(url,options)=>{
    const body=JSON.parse(options.body); calls.push({path:new URL(url).pathname,body});
    return respond(Object.keys((body.movie||body.show).ids).length?{}:{error:'id_err'},
      Object.keys((body.movie||body.show).ids).length?200:404);
  });
  try {
    const tracker=new SimklTracker(()=>session,s=>session=s,e=>errors.push(e));
    const play=tracker.createPlayback({server:{kind:'plex'},fetchExternalIds:async()=>({tmdb:603})},
      {id:'movie',type:'movie',raw:{title:'The Matrix',year:1999}});
    await play.event('start',30,100); await play.event('stop',90,100);
    assert.deepEqual(calls,[{path:'/scrobble/start',body:{movie:{ids:{tmdb:603}},progress:30}},
      {path:'/scrobble/stop',body:{movie:{ids:{tmdb:603}},progress:90}}]);
    assert.deepEqual(session.pendingStops,[]);assert.deepEqual(errors,[]);
  } finally {restore();}
});
test('stale saved 404 id_err is discarded and never alerts on fresh playback',async()=>{
  let session=saved({pendingStops:[{id:'old',body:{progress:81,movie:{ids:{tmdb:999}}}}]});
  const calls=[],errors=[];
  const restore=mock(async(url,options)=>{
    const body=JSON.parse(options.body);calls.push({path:new URL(url).pathname,body});
    return body.movie?respond({error:'id_err'},404):respond({});
  });
  try {
    const tracker=new SimklTracker(()=>session,s=>session=s,e=>errors.push(e));
    const play=tracker.createPlayback({server:{kind:'plex'},fetchExternalIds:async id=>{
      assert.equal(id,'show');return {tvdb:12345};}},
      {type:'episode',raw:{grandparentRatingKey:'show',parentIndex:1,index:3}});
    await play.event('start',30,100);
    assert.deepEqual(calls.map(c=>c.path),['/scrobble/start','/scrobble/stop']);
    assert.deepEqual(calls[0].body,{show:{ids:{tvdb:12345}},episode:{season:1,number:3},progress:30});
    assert.deepEqual(session.pendingStops,[]);
    assert.deepEqual(errors,[]);
    await play.event('pause',45,100);
    assert.deepEqual(calls.map(c=>c.path),['/scrobble/start','/scrobble/stop','/scrobble/pause']);
    const reloaded=new SimklTracker(()=>session,s=>session=s,e=>errors.push(e));
    await reloaded.retryPending();
    assert.equal(calls.length,3);
    assert.deepEqual(errors,[]);
  } finally {restore();}
});

test('transient saved Simkl failures retry quietly with persisted exponential cooldown',async()=>{
  let session=saved({pendingStops:[{id:'old',body:{progress:70,
    movie:{ids:{tmdb:999}}}}]});
  const calls=[],errors=[];
  const restore=mock(async(url,opts)=>{
    const path=new URL(url).pathname, body=JSON.parse(opts.body);
    calls.push({path,body});
    return body.movie?.ids.tmdb===999 ? respond({},503) : respond({});
  });
  try{
    const tracker=new SimklTracker(()=>session,value=>{session=value;},e=>errors.push(e));
    const live=tracker.createPlayback({server:{kind:'plex'}},movie);
    await live.event('start',10,100);
    assert.deepEqual(calls.map(c=>c.path),['/scrobble/start','/scrobble/stop']);
    assert.equal(session.pendingStops.length,1);
    assert.equal(session.pendingStops[0].attempts,1);
    assert.ok(session.pendingStops[0].retryAfter>Date.now()+50000);
    assert.deepEqual(errors,[]);
    await live.event('pause',20,100);
    assert.deepEqual(calls.map(c=>c.path),['/scrobble/start','/scrobble/stop','/scrobble/pause']);
    assert.deepEqual(errors,[]);
    const reloaded=new SimklTracker(()=>session,value=>{session=value;},e=>errors.push(e));
    await reloaded.retryPendingStops();
    assert.equal(calls.length,3,'cooldown must survive application reload');
    await reloaded.retryPending();
    assert.equal(calls.length,4,'explicit Settings Retry overrides local cooldown');
    assert.equal(session.pendingStops[0].attempts,2);
    assert.equal(errors.length,1,'only an explicitly requested retry reports a transient error');
  }finally{restore();}
});

test('new live playback supersedes a pending stop for the same identity',async()=>{
  let session=saved({pendingStops:[{id:'legacy-stop',body:{progress:85,
    movie:{ids:{imdb:'tt1234567',tmdb:9988},title:'Old title'}}}]});
  const calls=[],errors=[];
  const restore=mock(async(url,opts)=>{
    calls.push({path:new URL(url).pathname,body:JSON.parse(opts.body)});
    return respond({});
  });
  try{
    const tracker=new SimklTracker(()=>session,value=>{session=value;},e=>errors.push(e));
    const playback=tracker.createPlayback({server:{kind:'plex'}},movie);
    await playback.event('start',10,100);
    assert.deepEqual(calls.map(c=>c.path),['/scrobble/start'],
      'an older STOP cannot terminate the fresh viewing');
    assert.deepEqual(session.pendingStops,[]);
    await playback.event('stop',80,100);
    assert.deepEqual(calls.map(c=>c.path),['/scrobble/start','/scrobble/stop']);
    assert.deepEqual(errors,[]);
  }finally{restore();}
});

test('repeated saved stops for one identity are coalesced',()=>{
  let session=saved();
  const tracker=new SimklTracker(()=>session,value=>{session=value;});
  tracker.saveStop('first',{...scrobblePayload(movie),progress:50},tracker.epoch);
  tracker.saveStop('latest',{...scrobblePayload(movie),progress:95},tracker.epoch);
  assert.equal(session.pendingStops.length,1);
  assert.equal(session.pendingStops[0].id,'latest');
  assert.equal(session.pendingStops[0].body.progress,95);
});

test('Simkl tracker reads and writes movie/series personal ratings using matched IDs',async()=>{
 let session=saved(),calls=[];
 const restore=mock(async(url,opts)=>{
   const path=new URL(url).pathname,method=opts?.method||'GET';
   calls.push({path,method,body:opts?.body?JSON.parse(opts.body):null,headers:opts?.headers});
   if(path==='/sync/ratings/shows')return respond([{show:{ids:{tvdb:321,simkl:900}},user_rating:8}]);
   if(path==='/sync/ratings/movies')return respond([{movie:{ids:{imdb:'tt1234567'}},user_rating:9}]);
   return respond({added:{shows:1,movies:1}});
 });
 try{
   const tracker=new SimklTracker(()=>session,value=>session=value);
   const api={fetchExternalIds:async()=>({tvdb:321})};
   const show={id:'series',type:'show',raw:{Guid:[{id:'tvdb://321'}]}};
   assert.equal(await tracker.getTitleRating(api,show),8);
   assert.equal(await tracker.getTitleRating(api,movie),9);
   await tracker.rateTitle(api,show,7);
   await tracker.rateTitle(api,movie,10);
   await tracker.rateTitle(api,show,null);
   assert.deepEqual(calls.filter(c=>c.method==='POST').map(c=>[c.path,c.body]),[
      ['/sync/ratings',{shows:[{ids:{tvdb:321},rating:7}]}],
      ['/sync/ratings',{movies:[{ids:{imdb:'tt1234567',tmdb:9988},rating:10}]}],
      ['/sync/ratings/remove',{shows:[{ids:{tvdb:321}}]}]
   ]);
   assert.ok(calls.filter(c=>c.method==='GET').every(c=>c.headers['simkl-api-key']===SIMKL_CLIENT_ID));
 }finally{restore();}
});

test('Simkl personal rating snapshots coalesce concurrent reads and index other titles',async()=>{
  let complete;const calls=[];
  const pending=new Promise(resolve=>{complete=resolve;});
  const restore=mock(async(url)=>{
    const path=new URL(url).pathname;calls.push(path);
    if(path==='/sync/ratings/movies')return pending;
    return respond([]);
  });
  try{
    const tracker=new SimklTracker(()=>saved(),()=>{});
    const other={type:'movie',raw:{Guid:[{id:'imdb://tt7654321'}]}};
    const first=tracker.getTitleRating({},movie);
    const second=tracker.getTitleRating({},other);
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.deepEqual(calls,['/sync/ratings/movies'],'simultaneous lookups share one request');
    complete(respond([{movie:{ids:{imdb:'tt1234567'}},user_rating:9},
      {movie:{ids:{imdb:'tt7654321'}},user_rating:7}]));
    assert.deepEqual(await Promise.all([first,second]),[9,7]);
    assert.equal(await tracker.getTitleRating({},movie),9);
    assert.equal(await tracker.getTitleRating({},other),7);
    assert.deepEqual(calls,['/sync/ratings/movies'],'cached snapshots serve repeat navigation');
  }finally{restore();}
});
test('Simkl caches show and anime misses and only downloads each list once',async()=>{
  const calls=[];
  const restore=mock(async(url)=>{
    const path=new URL(url).pathname;calls.push(path);
    if(path==='/sync/ratings/shows')return respond([{show:{ids:{tvdb:123}},user_rating:8}]);
    if(path==='/sync/ratings/anime')return respond([{show:{ids:{tvdb:321}},user_rating:6}]);
    return respond([]);
  });
  try{
    const tracker=new SimklTracker(()=>saved(),()=>{});
    const show=n=>({type:'show',raw:{Guid:[{id:'tvdb://'+n}]}});
    assert.equal(await tracker.getTitleRating({},show(123)),8);
    assert.equal(await tracker.getTitleRating({},show(321)),6);
    assert.equal(await tracker.getTitleRating({},show(456)),null);
    assert.equal(await tracker.getTitleRating({},show(456)),null);
    assert.deepEqual(calls,['/sync/ratings/shows','/sync/ratings/anime']);
  }finally{restore();}
});
test('Simkl refreshes expired snapshots, retries failures, and preserves cache across token refresh',async()=>{
  let reads=0,fail=false,refreshes=0,session=saved();
  const restore=mock(async(url)=>{
    const path=new URL(url).pathname;
    if(path==='/oauth2/token'){refreshes++;return respond(token('simkl_at_rotated'));}
    if(path==='/sync/ratings/movies'){
      reads++;return fail?respond({},503):respond([{movie:{ids:{imdb:'tt1234567'}},user_rating:reads}]);
    }
    return respond([]);
  });
  try{
    const tracker=new SimklTracker(()=>session,value=>{session=value;});
    assert.equal(await tracker.getTitleRating({},movie),1);
    await tracker.refresh();
    assert.equal(await tracker.getTitleRating({},movie),1,'token rotation must retain the snapshot');
    assert.equal(reads,1);
    assert.equal(refreshes,1);
    tracker.personalRatingSnapshots.get('movies').at=Date.now()-10*60*1000;
    assert.equal(await tracker.getTitleRating({},movie),2);
    tracker.personalRatingSnapshots.get('movies').at=Date.now()-10*60*1000;
    fail=true;
    await assert.rejects(tracker.getTitleRating({},movie),/HTTP 503/);
    fail=false;
    assert.equal(await tracker.getTitleRating({},movie),4,'errors must not be cached');
  }finally{restore();}
});
test('Simkl rating changes invalidate relevant snapshots and failed writes do not',async()=>{
  let session=saved(),movieReads=0,showReads=0,animeReads=0,failWrite=false;
  const restore=mock(async(url,opts)=>{
    const path=new URL(url).pathname;
    if(path==='/sync/ratings/movies'){movieReads++;return respond([{movie:{ids:{imdb:'tt1234567'}},user_rating:movieReads}]);}
    if(path==='/sync/ratings/shows'){showReads++;return respond([]);}
    if(path==='/sync/ratings/anime'){animeReads++;return respond([{show:{ids:{tvdb:321}},user_rating:animeReads}]);}
    if(opts.method==='POST')return respond({},failWrite?503:200);
    return respond([]);
  });
  try{
    const tracker=new SimklTracker(()=>session,value=>{session=value;});
    const show={type:'show',raw:{Guid:[{id:'tvdb://321'}]}};
    assert.equal(await tracker.getTitleRating({},movie),1);
    assert.equal(await tracker.getTitleRating({},show),1);
    await tracker.rateTitle({},movie,8);tracker.lastWrite=0;
    assert.equal(await tracker.getTitleRating({},movie),2);
    assert.equal(await tracker.getTitleRating({},show),1,'movie writes must not clear show/anime');
    await tracker.rateTitle({},show,null);tracker.lastWrite=0;
    assert.equal(await tracker.getTitleRating({},show),2);
    assert.deepEqual([showReads,animeReads],[2,2]);
    failWrite=true;
    await assert.rejects(tracker.rateTitle({},movie,5),/HTTP 503/);
    assert.equal(await tracker.getTitleRating({},movie),2,'failed writes preserve cached reads');
    assert.equal(movieReads,2);
  }finally{restore();}
});
test('Simkl ignores stale in-flight personal ratings on account replacement',async()=>{
  let session=saved(),complete,reads=0;
  const pending=new Promise(resolve=>{complete=resolve;});
  const restore=mock(async(url)=>{
    if(new URL(url).pathname==='/sync/ratings/movies'){
      reads++;
      return reads===1?pending:respond([{movie:{ids:{imdb:'tt1234567'}},user_rating:4}]);
    }
    return respond([]);
  });
  try{
    const tracker=new SimklTracker(()=>session,value=>{session=value;});
    const first=tracker.getTitleRating({},movie);
    await new Promise(resolve=>setTimeout(resolve,0));
    tracker.reset();
    session=saved({accessToken:'simkl_at_other_account'});
    complete(respond([{movie:{ids:{imdb:'tt1234567'}},user_rating:10}]));
    assert.equal(await first,null,'data from a disconnected account is discarded');
    assert.equal(await tracker.getTitleRating({},movie),4);
    assert.equal(reads,2);
    session=saved({accessToken:'simkl_at_third_account'}); // Guard direct changes too.
    assert.equal(await tracker.getTitleRating({},movie),4);
    assert.equal(reads,3,'a new account cannot inherit another account snapshot');
  }finally{restore();}
});

test('Simkl preserves saved stops and backs off on ambiguous refresh failures',async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const original=saved({expiresAt:0,pendingStops:[{id:'pending',body:{...scrobblePayload(movie),progress:90}}]});
  let session=original, calls=0;
  const replies=[respond({error:'invalid_request'},400),respond({},401),
    new Response('<html>Forbidden</html>',{status:403}),respond({error:'invalid_grant'},503)];
  const restore=mock(async()=>replies[calls++] || respond(token('simkl_at_new')));
  try {
    const tracker=new SimklTracker(()=>session,next=>{session=next;});
    for (const [i,status] of [400,401,403,503].entries()) {
      await assert.rejects(tracker.refresh(),new RegExp('HTTP '+status));
      assert.equal(session,original);
      now+=5000*2**i-1;
      await assert.rejects(tracker.refresh(),/on hold/);
      assert.equal(calls,i+1);
      now++;
    }
    await tracker.refresh();
    assert.equal(session.accessToken,'simkl_at_new');
    assert.deepEqual(session.pendingStops,original.pendingStops);
  } finally {restore();}
});

test('Simkl refresh backoff does not carry over to another account',async()=>{
  let session=saved(), calls=0;
  const restore=mock(async()=>{
    if (!calls++) throw new Error('offline');
    return respond(token('simkl_at_relinked'));
  });
  try {
    const tracker=new SimklTracker(()=>session,next=>{session=next;});
    await assert.rejects(tracker.refresh(),/unreachable/);
    tracker.reset();
    session=saved({accessToken:'simkl_at_other'});
    await tracker.refresh();
    assert.equal(session.accessToken,'simkl_at_relinked');
  } finally {restore();}
});
