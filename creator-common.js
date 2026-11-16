/* Shared logic for all creator pages (ringkasan, brief, upload, progres, riwayat, akun)
   VERSI 2: Supabase-backed (vs localStorage-only di versi sebelumnya).

   Setiap halaman yang memuat file ini akan memiliki global window.CreatorApp:
     - session       (object session kreator: { userId, username, role, displayName, avatar })
     - userBrands    (array brand — saat ini semua kreator punya akses ke semua brand)
     - data          ({ briefs, progress, history, payments })  ← populated by refresh()
     - refresh()     (async — fetch ulang dari Supabase)
     - showToast(msg)
     - handleSignOut()
     - setStatusOverride(id, status)  ← write ke Supabase + refresh cache

   SETUP halaman:
     <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
     <script src="supabase-config.js"></script>
     <script src="supabase-client.js"></script>
     <script src="creator-common.js"></script>

   Halaman render content di dalam event listener 'creatorapp:ready' (data siap).
*/

(async function () {
  'use strict';

  // ---- session: single source of truth = Supabase Auth (sb.auth) ----
  // Tidak pakai localStorage mirror lagi. Supabase manage session persistence di sb.auth.
  // Kita cuma butuh: userId (sb.auth.user.id), username/role/displayName (dari profiles table).

  // Tunggu Supabase client siap
  function waitForSb() {
    return new Promise((resolve, reject) => {
      let tries = 0;
      (function tick() {
        if (window.sb) return resolve(window.sb);
        if (++tries > 50) return reject(new Error('Supabase client tidak tersedia'));
        setTimeout(tick, 60);
      })();
    });
  }

  let sb;
  try {
    sb = await waitForSb();
  } catch (e) {
    console.error('[creator-common] ' + e.message);
    alert('Gagal memuat Supabase. Cek koneksi internet lalu refresh halaman.');
    return;
  }

  // Verifikasi session Supabase valid (token belum expired)
  const { data: { user }, error: authErr } = await sb.auth.getUser();
  if (authErr || !user) {
    console.warn('[creator-common] Supabase session invalid/expired → logout');
    window.location.replace('screens-login.html');
    return;
  }

  // Lookup profile kreator dari Supabase (single source of truth)
  const { data: profile, error: profErr } = await sb.from('profiles')
    .select('id, username, role, display_name, avatar, phone, email, bank_name, bank_account')
    .eq('id', user.id)
    .single();
  if (profErr || !profile) {
    console.warn('[creator-common] profile tidak ditemukan → logout');
    window.location.replace('screens-login.html');
    return;
  }
  // Build session object dari Supabase (ganti sumber dari localStorage)
  const session = {
    userId: user.id,
    username: profile.username,
    role: profile.role,
    displayName: profile.display_name || profile.username,
    avatar: profile.avatar || null,
    userEmail: user.email,
    phone: profile.phone || '',
    email: profile.email || user.email || '',
    bankName: profile.bank_name || '',
    bankAccount: profile.bank_account || ''
  };

  // ---- brand list (semua kreator punya akses ke semua brand) ----
  const ALL_BRANDS = ['Jamuzen', 'CalmadeAI', 'Convictio.id', 'Gipsy Research'];

  // ---- greeting/lead fallback per username (kalau belum ada di profile) ----
  const DATA = {
    'kreator':    { greeting: 'Hai, Kreator, welcome back!', lead: 'Berikut ringkasan kerjaan kamu. Cek detail di menu sebelah kiri.' },
    'testing123': { greeting: 'Hai, Tester. Welcome back!',  lead: 'Anda login sebagai akun testing. Coba-coba semua fitur.' },
    'sasa.id':    { greeting: 'Hai, Sasa, welcome back!',    lead: 'Berikut ringkasan kerjaan kamu. Cek detail di menu sebelah kiri.' },
    'dimas.h':    { greeting: 'Hai, Dimas, welcome back!',   lead: 'Berikut ringkasan kerjaan kamu. Cek detail di menu sebelah kiri.' },
    'rangga.p':   { greeting: 'Hai, Rangga, welcome back!',  lead: 'Berikut ringkasan kerjaan kamu. Cek detail di menu sebelah kiri.' },
    'maya.n':     { greeting: 'Hai, Maya, welcome back!',    lead: 'Berikut ringkasan kerjaan kamu. Cek detail di menu sebelah kiri.' },
    'aulia.t':    { greeting: 'Hai, Aulia, welcome back!',   lead: 'Berikut ringkasan kerjaan kamu. Cek detail di menu sebelah kiri.' },
    'pipit':      { greeting: 'Hai, Pipit, welcome back!',   lead: 'Berikut ringkasan kerjaan kamu. Cek detail di menu sebelah kiri.' },
    'cherly':     { greeting: 'Hai, Cherly, welcome back!',  lead: 'Berikut ringkasan kerjaan kamu. Cek detail di menu sebelah kiri.' }
  };

  // ---- data cache (di-populate oleh refresh()) ----
  const data = {
    greeting: (DATA[session.username] || DATA['kreator']).greeting,
    lead:     (DATA[session.username] || DATA['kreator']).lead,
    briefs:   [],
    progress: [],
    history:  [],
    payments: []
  };

  // ---- refresh: fetch semua data kreator dari Supabase ----
  async function refresh() {
    const me = session.username;
    const [briefsRes, progressRes, historyRes, paymentsRes, scriptsRes, proofsRes] = await Promise.all([
      sb.from('briefs').select('*').order('created_at', { ascending: false }),
      sb.from('progress').select('*').eq('kreator', me).order('updated_at', { ascending: false }),
      sb.from('history').select('*').eq('kreator', me).order('reviewed_at', { ascending: false }),
      sb.from('payments').select('*').eq('kreator', me).order('submitted_at', { ascending: false }),
      sb.from('brief_scripts').select('*').eq('kreator', me),
      sb.from('payment_proofs').select('*').order('created_at', { ascending: false })
    ]);
    if (briefsRes.error)   console.error('[refresh] briefs', briefsRes.error);
    if (progressRes.error) console.error('[refresh] progress', progressRes.error);
    if (historyRes.error)  console.error('[refresh] history', historyRes.error);
    if (paymentsRes.error) console.error('[refresh] payments', paymentsRes.error);
    if (scriptsRes.error)  console.error('[refresh] scripts', scriptsRes.error);
    if (proofsRes.error)   console.error('[refresh] payment_proofs', proofsRes.error);
    data.briefs       = briefsRes.data       || [];
    data.progress     = progressRes.data     || [];
    data.history      = historyRes.data      || [];
    data.payments     = paymentsRes.data     || [];
    data.scripts      = scriptsRes.data      || [];
    data.paymentProofs = proofsRes.data      || [];
    return data;
  }

  // ---- script per-kreator per-brief (Supabase) ----
  // Tabel public.brief_scripts: unique(brief_id, kreator) — upsert by composite key.
  // localStorage tetap jadi fallback kalau Supabase error/offline, tapi primary adalah Supabase.
  async function loadScript(briefId) {
    if (!data.scripts) await refresh();
    const row = (data.scripts || []).find(s => s.brief_id === briefId);
    return row ? { script: row.script || '', status: row.status || 'draft' } : { script: '', status: 'draft' };
  }

  async function saveScript(briefId, fields) {
    const me = session.username;
    const payload = {
      brief_id: briefId,
      kreator: me,
      script: fields.script || '',
      status: fields.status || 'draft'
    };
    const res = await sb.from('brief_scripts').upsert(payload, { onConflict: 'brief_id,kreator' }).select();
    if (res.error) {
      console.error('[saveScript]', res.error);
      throw new Error('Simpan script gagal: ' + res.error.message);
    }
    // Update local cache supaya subsequent loadScript ga perlu refetch
    if (!Array.isArray(data.scripts)) data.scripts = [];
    const idx = data.scripts.findIndex(s => s.brief_id === briefId);
    if (idx >= 0) data.scripts[idx] = res.data[0];
    else data.scripts.push(res.data[0]);
    document.dispatchEvent(new CustomEvent('creatorapp:data-changed', { detail: { type: 'script', briefId } }));
    return res.data[0];
  }

  // ---- mutators ----
  async function setStatusOverride(id, status) {
    const { error } = await sb.from('progress')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id);
    if (error) {
      console.error('[setStatusOverride]', error);
      showToast('Gagal update status: ' + error.message, 'error');
      return false;
    }
    await refresh();
    document.dispatchEvent(new CustomEvent('creatorapp:data-changed', { detail: { type: 'status', id, status } }));
    return true;
  }

  // ---- topbar render ----
  function renderTopbar() {
    const sessAvatar = document.getElementById('session-avatar');
    const sessName   = document.getElementById('session-name');
    const sessMeta   = document.getElementById('session-meta');
    if (sessAvatar) {
      if (session.photo) {
        sessAvatar.innerHTML = '';
        const img = document.createElement('img');
        img.src = session.photo;
        img.alt = session.displayName || session.username || 'avatar';
        img.style.width = '100%';
        img.style.height = '100%';
        img.style.objectFit = 'cover';
        img.style.borderRadius = '50%';
        sessAvatar.appendChild(img);
      } else {
        sessAvatar.textContent = session.avatar || (session.username || '?').substring(0, 2).toUpperCase();
      }
    }
    if (sessName)   sessName.textContent   = session.displayName || session.username;
    if (sessMeta)   sessMeta.textContent   = 'Cek profil →';
  }

  // ---- topbar user-info clickable ----
  function wireUserInfoClick() {
    const userInfo = document.getElementById('user-info');
    if (userInfo) {
      userInfo.addEventListener('click', function () {
        window.location.href = 'screens-akun.html';
      });
    }
  }

  // ---- sign out ----
  async function handleSignOut(e) {
    if (e) e.preventDefault();
    try { await sb.auth.signOut(); } catch (_) {}
    // Supabase Auth auto-clear session token; ga perlu localStorage lagi
    window.location.href = 'screens-login.html';
  }
  function wireSignOut() {
    const btnSignOut = document.getElementById('btn-signout');
    const signoutLink = document.getElementById('signout-link');
    if (btnSignOut) btnSignOut.addEventListener('click', handleSignOut);
    if (signoutLink) signoutLink.addEventListener('click', handleSignOut);
  }

  // ---- toast ----
  let toastEl = null;
  function showToast(msg, kind) {
    if (!toastEl) toastEl = document.getElementById('toast');
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(toastEl._t);
    toastEl._t = setTimeout(() => toastEl.classList.remove('show'), 2400);
  }

  // ---- upload helpers (dipakai oleh brief-detail + legacy screens-upload) ----
  // Upload file ke Supabase Storage dengan path "{username}/{timestamp}-{filename}"
  // supaya RLS kreator self-upload jalan (policy baca folder pertama = username).
  async function uploadFile(file, bucket) {
    if (!file) return null;
    const me = session.username;
    const ts = Date.now();
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const path = `${me}/${ts}-${safeName}`;
    const { error } = await sb.storage.from(bucket).upload(path, file, {
      cacheControl: '3600',
      upsert: false,
      contentType: file.type || undefined
    });
    if (error) throw new Error('Upload ' + bucket + ' gagal: ' + error.message);
    return path;
  }

  // Submit progress row baru. Payload: { title, brand, status, video_url?, video_storage_path?, thumbnail_path?, brief_id?, meta? }
  //
  // PENTING: kalau ini revisi (payload.supersedeId diisi = progress row lama yang
  // diganti), row lama ditandai 'superseded' DULUAN. Tanpa ini, row lama tetap
  // status 'revisi' dan masih nongol di antrian review admin — admin bisa approve
  // row basi itu, jadinya satu brief punya 2 progress row dengan title sama →
  // 2 payment di fee panel (video_title duplikat).
  async function submitProgress(payload) {
    if (!session || !session.username) throw new Error('Session kreator tidak ditemukan');
    const newId = 'p-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    const payloadClean = Object.assign({}, payload);
    const supersedeId = payloadClean.supersedeId;
    delete payloadClean.supersedeId;
    const insertRes = await sb.from('progress').insert(Object.assign({
      id: newId,
      kreator: session.username,
      updated_at: new Date().toISOString()
    }, payloadClean));
    if (insertRes.error) throw new Error('Gagal simpan progress: ' + insertRes.error.message);
    // Tandai row lama superseded (best-effort — kalau gagal, row lama tetap ada
    // tapi minimal statusnya bukan 'revisi' lagi jadi ga ke-priority masuk antrian).
    if (supersedeId) {
      const supRes = await sb.from('progress')
        .update({ status: 'superseded' })
        .eq('id', supersedeId)
        .eq('kreator', session.username);
      if (supRes.error) console.warn('[submitProgress] supersede gagal', supersedeId, supRes.error.message);
    }
    await refresh();
    return newId;
  }

  // ---- Link referensi (video acuan buat kreator) ----
  //
  // Link biasanya di-copy-paste dari chat/Word/WhatsApp, jadi bisa ikut bawa
  // karaktersampah:
  //   - marker list di depan ("•", "‣", "-", "»")
  //   - karakter INVISIBLE (U+2060 word joiner, U+200B zero-width, BOM, NBSP)
  //   - whitespace di tengah (sisa line-wrap)
  //   - scheme rusak ("https:/host" — satu slash, harus dua)
  // Plus parameter tracking (Instagram/GA): 'dlrf' = deep-link redirect from →
  // Instagram ngarahin ke reel LAIN, jadi link acuan bisa 404 di web.
  //
  // Semua dibersihkan di sini. Fungsinya juga didaftarkan sebagai
  // window.cleanRefLink (lihat di bawah) supaya halaman HTML bisa panggil
  // tanpa bergantung object AdminApp / CreatorApp.
  const REF_TRACKING_PARAMS = [
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
    'srtk', 'dlrf', 'exln', 'igsh', 'igshid', 'si', 'fbclid', 'gclid',
    'ref', 'ref_src', 'share_id', '_r', '_d', 'mibextid'
  ];
  // Karakter zero-width / invisible yang sering ikut dari copy-paste Word/PDF
  // Dibuat via new RegExp (bukan regex literal) — \uXXXX di dalam string escape
  // dipahami semua engine, termasuk yang lama. Karakter ini INVISIBLE di layar,
  // jadi sulit ketahuan kalau nyangkut dari copy-paste.
  const REF_INVISIBLE_RE = new RegExp('[\\u200B-\\u200F\\u2028\\u2029\\u2060-\\u2064\\uFEFF]', 'g');
  // Marker list / bullet di awal string
  const REF_LEADING_MARKER_RE = new RegExp('^[\\s\\u2022\\u2023\\u25CF\\u25AA\\u25B8\\u25BA\\u00B7\\u25E6\\u25CB\\u2043\\u00BB\\u00AB*+\\-\\u2013\\u2014]+');

  function cleanRefLink(url) {
    let s = String(url == null ? '' : url);
    // 1) buang karakter invisible (copy-paste dari Word/PDF/WhatsApp)
    s = s.replace(REF_INVISIBLE_RE, '');
    // 2) NBSP & sejenis → spasi biasa
    s = s.replace(new RegExp('[\\u00A0\\u2007\\u202F]', 'g'), ' ');
    // 3) buang whitespace (URL nggak boleh ada spasi; line-wrap nyisa spasi di tengah)
    s = s.replace(/\s+/g, ' ').trim();
    // 4) buang marker list di depan ("•", "-", "‣", ...)
    s = s.replace(REF_LEADING_MARKER_RE, '').trim();
    if (!s) return '';
    // 5) perbaiki scheme rusak: "https:/host" → "https://host"
    s = s.replace(/^(https?):\/(?!\/)/i, '$1://');
    // 6) pastikan ada scheme. Tanpa scheme → browser anggap URL relatif →
    //    kliknya 404 di domain dashboard sendiri, bukan ke situs tujuan.
    if (!/^https?:\/\//i.test(s)) {
      if (/^\/\//.test(s)) s = 'https:' + s;
      else if (/^[\w-]+(\.[\w-]+)+([/?#]|$)/.test(s)) s = 'https://' + s;
      else return ''; // bukan URL sama sekali — jangan dipakai
    }
    // 7) buang parameter tracking, pertahankan param yang bermakna
    //    (mis. Google Drive '?id=', YouTube '?t=')
    let hash = '';
    const hashIdx = s.indexOf('#');
    if (hashIdx >= 0) { hash = s.slice(hashIdx); s = s.slice(0, hashIdx); }
    const qIdx = s.indexOf('?');
    if (qIdx < 0) return s + hash;
    const base = s.slice(0, qIdx);
    const kept = s.slice(qIdx + 1).split('&').filter(p => {
      if (!p) return false;
      let key = p.split('=')[0] || '';
      try { key = decodeURIComponent(key); } catch (_) {}
      key = key.trim().toLowerCase();
      return REF_TRACKING_PARAMS.indexOf(key) < 0;
    });
    return base + (kept.length ? '?' + kept.join('&') : '') + hash;
  }

  // Daftarkan global biar halaman HTML bisa panggil window.cleanRefLink(...) tanpa
  // bergantung pada object AdminApp / CreatorApp (yang baru ter-set setelah await).
  window.cleanRefLink = cleanRefLink;

  // Tandai satu progress row sebagai superseded (dipakai kalau admin/kreator
  // secara manual menggeser video ke versi baru tanpa insert baru).
  async function supersedeProgress(id) {
    if (!session || !session.username) throw new Error('Session kreator tidak ditemukan');
    const res = await sb.from('progress')
      .update({ status: 'superseded' })
      .eq('id', id)
      .eq('kreator', session.username);
    if (res.error) throw new Error('Gagal menandai video lama: ' + res.error.message);
    await refresh();
    return true;
  }

  // ---- save profile (display_name, phone, email, bank_name, bank_account) ----
  // Single source of truth = Supabase profiles table.
  async function saveProfile(fields) {
    if (!session || !session.userId) throw new Error('Session tidak ditemukan');
    // Whitelist kolom yang boleh di-update dari kreator side
    const allowed = {};
    if (typeof fields.displayName === 'string') allowed.display_name = fields.displayName;
    if (typeof fields.phone === 'string') allowed.phone = fields.phone;
    if (typeof fields.email === 'string') allowed.email = fields.email;
    if (typeof fields.bankName === 'string') allowed.bank_name = fields.bankName;
    if (typeof fields.bankAccount === 'string') allowed.bank_account = fields.bankAccount;
    if (typeof fields.avatar === 'string' || fields.avatar === null) allowed.avatar = fields.avatar;
    if (Object.keys(allowed).length === 0) return;
    const updRes = await sb.from('profiles').update(allowed).eq('id', session.userId);
    if (updRes.error) throw new Error('Simpan profil gagal: ' + updRes.error.message);
    // Update local session mirror
    if (allowed.display_name != null) session.displayName = allowed.display_name;
    if (allowed.phone != null) session.phone = allowed.phone;
    if (allowed.email != null) session.email = allowed.email;
    if (allowed.bank_name != null) session.bankName = allowed.bank_name;
    if (allowed.bank_account != null) session.bankAccount = allowed.bank_account;
    if (allowed.avatar !== undefined) session.avatar = allowed.avatar;
    await refresh();
  }

  // ---- expose API ----
  const A = {
    sb,
    session,
    userBrands: ALL_BRANDS,
    data,
    refresh,
    setStatusOverride,
    loadScript,
    saveScript,
    uploadFile,
    submitProgress,
    supersedeProgress,
    // Progress row yang masih aktif — yang 'superseded' (versi lama yg udah
    // diganti revisi) disembunyiin dari semua list/count.
    activeProgress: () => (data.progress || []).filter(p => p.status !== 'superseded'),
    // Bersihin link referensi (buang param tracking IG/GA + pastikan ada scheme).
    // Dipakai halaman brief detail biar link yg SUDAH tersimpan ikut bersih
    // tanpa perlu admin simpan ulang.
    cleanRefLink,
    saveProfile,
    getProofs: (paymentId) => (data.paymentProofs || []).filter(p => p.payment_id === paymentId),
    getProofDownloadUrl: async (filePath, expiresIn) => {
      const opts = expiresIn || 3600;
      const res = await sb.storage.from('payment-proofs').createSignedUrl(filePath, opts);
      if (res.error) throw new Error('Buat link download gagal: ' + res.error.message);
      return res.signedUrl;
    },
    renderTopbar,
    wireSignOut,
    handleSignOut,
    showToast
  };
  window.CreatorApp = A;

  // ---- auto-init: refresh data dulu, baru kasih tau halaman ----
  try {
    await refresh();
  } catch (e) {
    console.error('[creator-common] refresh gagal', e);
    showToast('Gagal memuat data. Cek koneksi lalu refresh.', 'error');
  }

  renderTopbar();
  wireSignOut();
  wireUserInfoClick();

  // ---- realtime subscription: brief_scripts ----
  console.log('[realtime] setting up brief_scripts subscription for kreator:', session.username);
  try {
    const channel = sb.channel('brief_scripts_' + session.username)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'brief_scripts',
          filter: 'kreator=eq.' + session.username
        },
        async (payload) => {
          console.log('[realtime] script change received:', payload.eventType, payload.new || payload.old);
          // Update local cache
          if (!Array.isArray(data.scripts)) data.scripts = [];
          if (payload.eventType === 'DELETE') {
            const idx = data.scripts.findIndex(s => s.brief_id === payload.old.brief_id);
            if (idx >= 0) data.scripts.splice(idx, 1);
          } else {
            // INSERT or UPDATE
            const row = payload.new;
            const idx = data.scripts.findIndex(s => s.brief_id === row.brief_id);
            if (idx >= 0) data.scripts[idx] = row;
            else data.scripts.push(row);
          }
          // Dispatch event supaya halaman re-render
          document.dispatchEvent(new CustomEvent('creatorapp:data-changed', {
            detail: { type: 'script', briefId: (payload.new || payload.old).brief_id, source: 'realtime' }
          }));
        }
      )
      .subscribe((status, err) => {
        console.log('[realtime] brief_scripts status:', status, err ? 'err=' + JSON.stringify(err) : '');
      });
    // Cleanup saat page unload
    window.addEventListener('beforeunload', () => {
      try { sb.removeChannel(channel); } catch (_) {}
    });
  } catch (e) {
    console.error('[realtime] brief_scripts subscription error:', e);
  }

  // ---- realtime subscription: payment_proofs (kreator lihat bukti transfer baru) ----
  try {
    const proofsChannel = sb.channel('payment_proofs_kreator_' + session.username)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'payment_proofs' },
        async (payload) => {
          console.log('[realtime] payment_proof change:', payload.eventType);
          await refresh();
          const ev = payload.new || payload.old;
          if (ev) {
            document.dispatchEvent(new CustomEvent('creatorapp:data-changed', {
              detail: { type: payload.eventType === 'DELETE' ? 'proof-delete' : 'proof-upload', paymentId: ev.payment_id, source: 'realtime' }
            }));
          }
        }
      )
      .subscribe((status) => {
        console.log('[realtime] payment_proofs status:', status);
      });
    window.addEventListener('beforeunload', () => {
      try { sb.removeChannel(proofsChannel); } catch (_) {}
    });
  } catch (e) {
    console.error('[realtime] payment_proofs subscription error:', e);
  }

  // ---- realtime subscription: briefs (kreator liat brief baru di-assign) ----
  // Admin bikin brief baru → realtime broadcast → kreator langsung liat di Brief & script
  try {
    const briefsChannel = sb.channel('briefs_kreator_' + session.username)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'briefs' },
        async (payload) => {
          console.log('[realtime] brief change:', payload.eventType);
          await refresh();
          document.dispatchEvent(new CustomEvent('creatorapp:data-changed', {
            detail: { type: 'brief-' + payload.eventType.toLowerCase(), briefId: (payload.new || payload.old).id, source: 'realtime' }
          }));
        }
      )
      .subscribe((status) => {
        console.log('[realtime] briefs status:', status);
      });
    window.addEventListener('beforeunload', () => {
      try { sb.removeChannel(briefsChannel); } catch (_) {}
    });
  } catch (e) {
    console.error('[realtime] briefs subscription error:', e);
  }

  // Beri tahu halaman: data sudah siap
  document.dispatchEvent(new CustomEvent('creatorapp:ready', { detail: { data } }));
})();