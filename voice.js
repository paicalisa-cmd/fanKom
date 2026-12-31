// ห้องเสียง: WebRTC ต่อตรงระหว่างผู้ใช้ ใช้ Firestore ส่งสัญญาณเริ่มต้น
const ICE = {iceServers: [{urls: "stun:stun.l.google.com:19302"}]};

// เปลี่ยนระดับเสียง (pitch) ด้วย delay line สองหัวอ่านสลับกัน
const WORKLET = `registerProcessor("pitch", class extends AudioWorkletProcessor {
  constructor(o){ super(); this.r=o.processorOptions.ratio; this.b=new Float32Array(16384); this.w=0; this.p=0; }
  process([i],[o]){
    const x=i[0]; if(!x) return true; const L=2048, N=this.b.length;
    for(let n=0;n<x.length;n++){
      this.b[this.w]=x[n];
      this.p=(this.p+(1-this.r)/L+1)%1;
      let y=0;
      for(const q of [this.p,(this.p+.5)%1]){
        const at=(this.w-q*L+N)%N, k=Math.floor(at), f=at-k;
        y+=(this.b[k]*(1-f)+this.b[(k+1)%N]*f)*Math.sin(Math.PI*q)**2;
      }
      for(const c of o) c[n]=y;
      this.w=(this.w+1)%N;
    }
    return true;
  }
});`;

export const EFFECTS = {normal: "ปกติ", deep: "เสียงทุ้ม", high: "เสียงแหลม", robot: "หุ่นยนต์", radio: "วิทยุสื่อสาร", echo: "เสียงก้อง"};

export function createVoice({db, fs, me, panel, onError}) {
  let s = null; // สถานะของห้องที่เข้าอยู่

  const el = (tag, text, cls) => { const e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; };
  const slider = (max, value, label, fn) => {
    const i = el("input"); i.type = "range"; i.min = 0; i.max = max; i.value = value;
    i.setAttribute("aria-label", label); i.oninput = () => fn(i.value / 100); return i;
  };

  function applyEffect(name) {
    const {ctx, source, gain} = s;
    source.disconnect(); s.nodes.forEach(n => { n.disconnect(); n.stop?.(); }); s.nodes = [];
    const add = n => (s.nodes.push(n), n);
    if (name === "deep" || name === "high") {
      const p = add(new AudioWorkletNode(ctx, "pitch", {outputChannelCount: [1], processorOptions: {ratio: name === "deep" ? 0.75 : 1.45}}));
      source.connect(p).connect(gain);
    } else if (name === "robot") {
      const ring = add(ctx.createGain()), osc = add(ctx.createOscillator());
      ring.gain.value = 0; osc.frequency.value = 55; osc.connect(ring.gain); osc.start();
      source.connect(ring).connect(gain);
    } else if (name === "radio") {
      const f = add(ctx.createBiquadFilter()); f.type = "bandpass"; f.frequency.value = 1700; f.Q.value = 1.2;
      source.connect(f).connect(gain);
    } else if (name === "echo") {
      const d = add(ctx.createDelay()), back = add(ctx.createGain());
      d.delayTime.value = 0.22; back.gain.value = 0.4;
      source.connect(gain); source.connect(d); d.connect(back).connect(d); d.connect(gain);
    } else source.connect(gain);
  }

  const signal = (to, peer, data) => fs.addDoc(fs.collection(db, "servers", s.server, "voice", to, "inbox"),
    {from: me, fromSession: s.session, toSession: peer.session, data: JSON.stringify(data)}).catch(onError);

  function drop(id) {
    const p = s?.peers.get(id);
    if (!p) return;
    p.pc.close(); p.audio.remove(); p.row.remove(); s.peers.delete(id);
  }

  function peer(id, session, name) {
    let p = s.peers.get(id);
    if (p && p.session === session) return p;
    drop(id);
    const pc = new RTCPeerConnection(ICE), audio = el("audio"), row = el("div", "", "peer"), label = el("small", name);
    audio.autoplay = true; document.body.append(audio);
    row.append(label, slider(100, 100, "ความดังของ " + name, v => audio.volume = v));
    s.list.append(row);
    p = {pc, audio, row, session, queue: []};
    s.peers.set(id, p);
    s.out.stream.getTracks().forEach(t => pc.addTrack(t, s.out.stream));
    pc.ontrack = e => { audio.srcObject = e.streams[0]; audio.play().catch(() => {}); };
    pc.onicecandidate = e => e.candidate && s && signal(id, p, {candidate: e.candidate.toJSON()});
    pc.onconnectionstatechange = () => {
      label.textContent = name + (pc.connectionState === "connected" ? " 🟢" : pc.connectionState === "failed" ? " ⚠️ ต่อไม่ติด" : " …");
    };
    return p;
  }

  async function receive(msg) {
    if (!s || msg.toSession !== s.session) return;
    const info = s.people.get(msg.from);
    const d = JSON.parse(msg.data);
    let p = s.peers.get(msg.from);
    if (d.description?.type === "offer") p = peer(msg.from, msg.fromSession, info?.name || "เพื่อน");
    if (!p || p.session !== msg.fromSession) {
      if (d.candidate) s.early.push(msg);
      return;
    }
    if (d.description) {
      await p.pc.setRemoteDescription(d.description);
      if (d.description.type === "offer") {
        await p.pc.setLocalDescription(await p.pc.createAnswer());
        signal(msg.from, p, {description: p.pc.localDescription.toJSON()});
      }
      for (const c of p.queue.splice(0)) await p.pc.addIceCandidate(c);
      for (const m of s.early.splice(0)) await receive(m);
    } else if (p.pc.remoteDescription) await p.pc.addIceCandidate(d.candidate);
    else p.queue.push(d.candidate);
  }

  async function offer(id, info) {
    const p = peer(id, info.session, info.name);
    await p.pc.setLocalDescription(await p.pc.createOffer());
    signal(id, p, {description: p.pc.localDescription.toJSON()});
  }

  function draw(state) {
    panel.hidden = false;
    const head = el("b", "🔊 " + state.serverName);
    const mute = el("button", "🎙️ เปิดไมค์อยู่"), leaveBtn = el("button", "📴 วางสาย");
    mute.type = leaveBtn.type = "button";
    mute.onclick = () => {
      const t = state.out.stream.getAudioTracks()[0];
      t.enabled = !t.enabled;
      mute.textContent = t.enabled ? "🎙️ เปิดไมค์อยู่" : "🔇 ปิดไมค์";
    };
    leaveBtn.onclick = () => leave();
    const select = el("select"); select.setAttribute("aria-label", "เปลี่ยนเสียง");
    for (const [v, t] of Object.entries(EFFECTS)) { const o = el("option", t); o.value = v; select.append(o); }
    select.onchange = () => applyEffect(select.value);
    const test = el("label"), check = el("input");
    check.type = "checkbox";
    check.onchange = () => check.checked ? state.gain.connect(state.ctx.destination) : state.gain.disconnect(state.ctx.destination);
    test.append(check, " ฟังเสียงตัวเอง (ใส่หูฟัง)");
    const meter = el("meter"); meter.min = 0; meter.max = 0.3;
    const buttons = el("div", "", "pair"); buttons.append(mute, leaveBtn);
    state.list = el("div");
    panel.replaceChildren(head, buttons, el("small", "ความดังไมค์"), slider(200, 100, "ความดังไมค์", v => state.gain.gain.value = v),
      meter, el("small", "เปลี่ยนเสียง"), select, test, state.list);
    const data = new Float32Array(state.analyser.fftSize);
    state.meterTimer = setInterval(() => {
      state.analyser.getFloatTimeDomainData(data);
      meter.value = Math.sqrt(data.reduce((a, x) => a + x * x, 0) / data.length);
    }, 100);
  }

  let joining = false;
  async function join(server, serverName) {
    if (joining || s?.server === server) return;
    joining = true;
    try {
      await leave();
      const ctx = new AudioContext();
      ctx.resume();
      let mic;
      try {
        mic = await navigator.mediaDevices.getUserMedia({audio: {echoCancellation: true, noiseSuppression: true, autoGainControl: true}});
        const url = URL.createObjectURL(new Blob([WORKLET], {type: "text/javascript"}));
        await ctx.audioWorklet.addModule(url);
        URL.revokeObjectURL(url);
      } catch (e) {
        mic?.getTracks().forEach(t => t.stop()); ctx.close();
        throw new Error("เปิดไมค์ไม่ได้ ตรวจสิทธิ์ไมโครโฟนในเบราว์เซอร์ (" + e.message + ")");
      }
      const state = s = {server, serverName, ctx, mic, session: crypto.randomUUID(), nodes: [], peers: new Map(), people: new Map(), early: [], stops: []};
      state.source = ctx.createMediaStreamSource(mic);
      state.gain = ctx.createGain();
      state.out = ctx.createMediaStreamDestination();
      state.analyser = ctx.createAnalyser();
      state.gain.connect(state.out); state.gain.connect(state.analyser);
      applyEffect("normal");
      draw(state);
      const mine = fs.doc(db, "servers", server, "voice", me);
      const announce = () => fs.setDoc(mine, {name: state.name, session: state.session, seen: fs.serverTimestamp()});
      state.name = (await fs.getDoc(fs.doc(db, "users", me))).data()?.name || "เพื่อน";
      await announce();
      state.beat = setInterval(() => announce().catch(onError), 20000);

      // รับสัญญาณทีละข้อความตามลำดับ
      let chain = Promise.resolve();
      state.stops.push(fs.onSnapshot(fs.collection(db, "servers", server, "voice", me, "inbox"), snap => {
        for (const c of snap.docChanges()) if (c.type === "added") {
          const msg = c.doc.data();
          chain = chain.then(() => receive(msg)).catch(e => console.warn(e));
          fs.deleteDoc(c.doc.ref).catch(() => {});
        }
      }, onError));
      state.stops.push(fs.onSnapshot(fs.collection(db, "servers", server, "voice"), snap => {
        const fresh = snap.docs.filter(d => d.id !== me && Date.now() - (d.data().seen?.toMillis?.() ?? Date.now()) < 60000);
        state.people = new Map(fresh.map(d => [d.id, d.data()]));
        for (const id of [...state.peers.keys()]) if (!state.people.has(id)) drop(id);
        // ฝั่งที่ id น้อยกว่าเป็นคนเริ่มเชื่อมต่อ
        for (const [id, info] of state.people)
          if (me < id && state.peers.get(id)?.session !== info.session) offer(id, info).catch(onError);
      }, onError));
    } catch (e) {
      await leave();
      onError(e);
    } finally { joining = false; }
  }

  async function leave() {
    if (!s) return;
    const old = s;
    old.stops.forEach(f => f());
    for (const id of [...old.peers.keys()]) drop(id);
    s = null;
    clearInterval(old.beat); clearInterval(old.meterTimer);
    old.mic.getTracks().forEach(t => t.stop());
    old.ctx.close();
    panel.hidden = true; panel.replaceChildren();
    await fs.deleteDoc(fs.doc(db, "servers", old.server, "voice", me)).catch(() => {});
  }

  return {join, leave, get server() { return s?.server; }};
}
