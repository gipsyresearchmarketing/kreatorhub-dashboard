/* Shared admin logic — auth guard, data helpers, action handlers.
   VERSI 1: Supabase-backed.

   SETUP halaman:
     <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
     <script src="supabase-config.js"></script>
     <script src="supabase-client.js"></script>
     <script src="admin-common.js"></script>

   Setiap halaman yang load ini akan punya window.AdminApp:
     - session        (object: { userId, username, role, displayName, avatar })
     - sb             (Supabase client)
     - refresh()      (fetch ulang briefs + progress + history + payments + profiles)
     - data           ({ briefs, progress, history, payments, profiles })
     - showToast(msg, kind?)
     - approveProgress(id, feedback, channel?)
     - rejectProgress(id, feedback, channel?)
     - requestRevision(id, feedback, channel?)
     - createBrief({ brand, title, meta, deadline })
     - updatePayment(id, fields)
     - handleSignOut()

   Halaman render content di dalam event listener 'adminapp:ready'.
*/

(async function () {
  'use strict';

  // Fee default per video di-approve kalau fee brief dikosongin (editable di panel
  // Fee kreator & Disetujui). Dulu 300000, padahal fee standar yang dipake = 10 rb,
  // jadi brief tanpa fee tiba-tiba nongol Rp 300 rb.
  const DEFAULT_FEE = 10000;

  // Resolve fee untuk auto-create payment:
  // 1) fields.fee (admin override pas vote, kalo ada) → 2) brief.fee (kalo brief
  //    punya nominal) → 3) DEFAULT_FEE fallback
  function resolveFeeForItem(item, fieldsFee) {
    if (fieldsFee != null) return Number(fieldsFee);
    if (item && item.brief_id) {
      const brief = (data.briefs || []).find(b => b.id === item.brief_id);
      if (brief && brief.fee != null) return Number(brief.fee);
    }
    return DEFAULT_FEE;
  }

  // ---- session: single source of truth = Supabase Auth + profiles table ----
  // Tidak pakai localStorage mirror. sb.auth manage token, profiles simpan role/username/displayName.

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
    console.error('[admin-common] ' + e.message);
    alert('Gagal memuat Supabase. Cek koneksi internet lalu refresh halaman.');
    return;
  }

  // Verifikasi session Supabase valid
  const { data: { user }, error: authErr } = await sb.auth.getUser();
  if (authErr || !user) {
    console.warn('[admin-common] Supabase session invalid → logout');
    window.location.replace('screens-login.html');
    return;
  }

  // Pastikan role admin (cocok dengan profiles.role)
  const { data: profile, error: profErr } = await sb.from('profiles')
    .select('id, username, role, display_name, avatar, is_finance, is_super_admin, brand_access, is_approved').eq('id', user.id).single();
  if (profErr || !profile || profile.role !== 'admin') {
    console.warn('[admin-common] bukan admin, redirect ke login');
    window.location.replace('screens-login.html');
    return;
  }
  // Gate verifikasi: admin baru perlu approval super admin (Bagas)
  if (!profile.is_approved) {
    console.warn('[admin-common] akun admin belum diverifikasi');
    alert('Akun admin menunggu verifikasi dari super admin (Bagas).\n\nHubungi WA 628977270062 untuk aktivasi.');
    try { await sb.auth.signOut(); } catch (_) {}
    window.location.replace('screens-login.html');
    return;
  }
  // Gate brand_access: admin brand wajib punya minimal 1 brand, atau super admin
  const isSuper = !!profile.is_super_admin;
  const brandAccess = Array.isArray(profile.brand_access) ? profile.brand_access : [];
  if (!isSuper && brandAccess.length === 0) {
    console.warn('[admin-common] admin tanpa brand_access');
    alert('Akun admin butuh brand_access yang ditetapkan. Hubungi super admin (Bagas).');
    try { await sb.auth.signOut(); } catch (_) {}
    window.location.replace('screens-login.html');
    return;
  }

  // Build session object dari Supabase (single source of truth)
  const session = {
    userId: user.id,
    username: profile.username,
    role: profile.role,
    isFinance: !!profile.is_finance,
    isSuperAdmin: isSuper,
    brandAccess: brandAccess,
    isApproved: !!profile.is_approved,
    displayName: profile.display_name || profile.username,
    avatar: profile.avatar || null,
    userEmail: user.email
  };

  // ---- data cache (populated by refresh()) ----
  const data = {
    briefs:   [],
    progress: [],
    history:  [],
    payments: [],
    profiles: [],
    approvals: [],
    paymentProofs: []
  };

  async function refresh() {
    const [briefsRes, progressRes, historyRes, paymentsRes, profilesRes, scriptsRes, approvalsRes, proofsRes, libraryRes] = await Promise.all([
      sb.from('briefs').select('*').order('created_at', { ascending: false }),
      sb.from('progress').select('*').order('updated_at', { ascending: false }),
      sb.from('history').select('*').order('reviewed_at', { ascending: false }),
      sb.from('payments').select('*').order('submitted_at', { ascending: false }),
      sb.from('profiles').select('*').order('username'),
      sb.from('brief_scripts').select('*'),
      sb.from('approvals').select('*'),
      sb.from('payment_proofs').select('*').order('created_at', { ascending: false }),
      sb.from('script_library').select('*').order('script_number', { ascending: true })
    ]);
    if (briefsRes.error)   console.error('[refresh] briefs', briefsRes.error);
    if (progressRes.error) console.error('[refresh] progress', progressRes.error);
    if (historyRes.error)  console.error('[refresh] history', historyRes.error);
    if (paymentsRes.error) console.error('[refresh] payments', paymentsRes.error);
    if (profilesRes.error) console.error('[refresh] profiles', profilesRes.error);
    if (scriptsRes.error)  console.error('[refresh] scripts', scriptsRes.error);
    if (approvalsRes.error) console.error('[refresh] approvals', approvalsRes.error);
    if (proofsRes.error)   console.error('[refresh] payment_proofs', proofsRes.error);
    if (libraryRes.error)  console.error('[refresh] script_library', libraryRes.error);
    data.briefs       = briefsRes.data       || [];
    data.progress     = progressRes.data     || [];
    data.history      = historyRes.data      || [];
    data.payments     = paymentsRes.data     || [];
    data.profiles     = profilesRes.data     || [];
    data.scripts      = scriptsRes.data      || [];
    data.approvals    = approvalsRes.data    || [];
    data.paymentProofs = proofsRes.data      || [];
    data.library      = libraryRes.data      || [];
    console.log('[admin-common] progress rows fetched:', data.progress.length, data.progress);
    return data;
  }

  // ---- approvals (multi-admin quorum, varies per brand) ----
  // Gipsy Research: 3/5 admin quorum (sesuai agreement awal).
  // CalmadeAI / Jamuzen / Convictio.id: 1 admin (single-admin acc).
  // Fee: single-admin (tidak pakai quorum), tetap pakai updatePayment.
  const BRAND_QUORUM = {
    'Gipsy Research': 3,
    'CalmadeAI':      1,
    'Jamuzen':        1,
    'Convictio.id':   1
  };
  // Total admin per brand (untuk display "X/N" + vote bar width).
  // Single-admin brand: 1 vote = 100% bar. Multi-admin Gipsy: 5 total.
  const BRAND_TOTAL_ADMINS = {
    'Gipsy Research': 5,
    'CalmadeAI':      1,
    'Jamuzen':        1,
    'Convictio.id':   1
  };
  const APPROVAL_QUORUM = 3;  // legacy default — actual lookup via getBrandQuorum(brand)
  const TOTAL_ADMINS = 5;     // legacy default — actual lookup via getBrandTotalAdmins(brand)

  function getBrandQuorum(brand) {
    return (BRAND_QUORUM && BRAND_QUORUM[brand]) || APPROVAL_QUORUM;
  }
  function getBrandTotalAdmins(brand) {
    return (BRAND_TOTAL_ADMINS && BRAND_TOTAL_ADMINS[brand]) || TOTAL_ADMINS;
  }

  function voteCounts(targetType, targetId) {
    const rows = (data.approvals || []).filter(a => a.target_type === targetType && a.target_id === targetId);
    const counts = { approve: 0, revisi: 0, reject: 0, selesai: 0, voters: [] };
    rows.forEach(r => {
      if (counts[r.decision] !== undefined) counts[r.decision]++;
      counts.voters.push(r.admin_username);
    });
    return counts;
  }
  function myVote(targetType, targetId) {
    if (!session || !session.username) return null;
    const row = (data.approvals || []).find(a =>
      a.target_type === targetType && a.target_id === targetId && a.admin_username === session.username
    );
    return row ? row.decision : null;
  }
  async function castVote(targetType, targetId, decision, comment) {
    if (!session || !session.username) throw new Error('Session admin tidak ditemukan');
    const VALID_DECISIONS = ['approve', 'revisi', 'reject', 'selesai'];
    if (!VALID_DECISIONS.includes(decision)) throw new Error('Decision tidak valid: ' + decision);
    const payload = {
      target_type: targetType,
      target_id: targetId,
      admin_username: session.username,
      decision,
      comment: comment || null
    };
    const res = await sb.from('approvals').upsert(payload, { onConflict: 'target_type,target_id,admin_username' }).select();
    if (res.error) throw new Error('Vote gagal: ' + res.error.message);
    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
      detail: { type: 'vote', targetType, targetId }
    }));
    return res.data[0];
  }
  function quorumReached(counts, brand) {
    const q = getBrandQuorum(brand);
    return counts.approve >= q
        || counts.revisi >= q
        || counts.reject >= q
        || counts.selesai >= q;
  }
  function finalDecision(counts, brand) {
    const q = getBrandQuorum(brand);
    if (counts.approve >= q) return 'approved';
    if (counts.revisi >= q) return 'revisi';
    if (counts.reject >= q) return 'rejected';
    if (counts.selesai >= q) return 'selesai';
    return null;
  }

  // ---- payment proofs (upload bukti transfer) ----
  // Path convention: "{payment_id}/{uuid}.{ext}"
  function getProofs(paymentId) {
    return (data.paymentProofs || []).filter(p => p.payment_id === paymentId);
  }
  async function uploadPaymentProof(paymentId, file, note) {
    if (!session || !session.username) throw new Error('Session admin tidak ditemukan');
    if (!session.isFinance) throw new Error('Akses ditolak: cuma finance (Putri) yang boleh upload bukti');
    if (!file) throw new Error('File wajib diisi');
    const ext = (file.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '');
    const filePath = `${paymentId}/${crypto.randomUUID()}.${ext}`;
    // Upload ke Storage
    const upRes = await sb.storage.from('payment-proofs').upload(filePath, file, {
      cacheControl: '3600',
      upsert: false,
      contentType: file.type || 'application/octet-stream'
    });
    if (upRes.error) throw new Error('Upload gagal: ' + upRes.error.message);
    // Insert metadata row
    const ins = await sb.from('payment_proofs').insert({
      payment_id: paymentId,
      file_path: filePath,
      file_name: file.name,
      mime_type: file.type || null,
      file_size: file.size || null,
      note: note || null,
      uploaded_by: session.username
    }).select();
    if (ins.error) {
      // Rollback file upload
      try { await sb.storage.from('payment-proofs').remove([filePath]); } catch (_) {}
      throw new Error('Simpan metadata gagal: ' + ins.error.message);
    }
    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', { detail: { type: 'proof-upload', paymentId } }));
    return ins.data[0];
  }
  async function deletePaymentProof(proofId) {
    if (!session || !session.isFinance) throw new Error('Akses ditolak: cuma finance (Putri) yang boleh hapus bukti');
    const proof = (data.paymentProofs || []).find(p => p.id === proofId);
    if (!proof) return;
    const remRes = await sb.storage.from('payment-proofs').remove([proof.file_path]);
    if (remRes.error) throw new Error('Hapus file gagal: ' + remRes.error.message);
    const delRes = await sb.from('payment_proofs').delete().eq('id', proofId);
    if (delRes.error) throw new Error('Hapus metadata gagal: ' + delRes.error.message);
    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', { detail: { type: 'proof-delete', paymentId: proof.payment_id } }));
  }
  // Get signed download URL (valid 1 jam)
  async function getProofDownloadUrl(filePath, expiresIn) {
    const opts = expiresIn ? { expiresIn } : { expiresIn: 3600 };
    const res = await sb.storage.from('payment-proofs').createSignedUrl(filePath, opts.expiresIn);
    if (res.error) throw new Error('Buat link download gagal: ' + res.error.message);
    return res.signedUrl;
  }

  // ---- action: approve / reject / revision ----
  // Update progress.status, insert ke history (snapshot), return ke halaman kreator via notify.
  async function recordDecision(progressId, decision, feedback) {
    const item = data.progress.find(p => p.id === progressId);
    if (!item) throw new Error('Progress ' + progressId + ' tidak ditemukan');

    const statusMap = {
      approve:  'approved',
      revision: 'revisi',
      reject:   'rejected'
    };
    const newStatus = statusMap[decision];
    if (!newStatus) throw new Error('Decision tidak valid: ' + decision);

    // 1) Update progress
    const updRes = await sb.from('progress').update({
      status: newStatus,
      updated_at: new Date().toISOString()
    }).eq('id', progressId);
    if (updRes.error) throw new Error('Update progress gagal: ' + updRes.error.message);

    // 1b) Catat vote di tabel approvals.
    //     Kenapa: brief detail nampilin counter "Setujui X/N" yang dibaca dari
    //     voteCounts('video', progressId) → tabel approvals. Path approve dari
    //     ANTRIAN (recordDecision) dulu ga nulis ke approvals sama sekali, jadi
    //     video yg udah di-approve dari antrian tetap nampilin "0/0" di brief
    //     detail. Sekarang vote-nya ikut dicatat biar counter konsisten.
    //     (decision 'revision' ga bisa disimpan — CHECK constraint approvals cuma
    //      izinkan 'approve'/'reject'.)
    if (decision === 'approve' || decision === 'reject') {
      try {
        const voteRes = await sb.from('approvals').upsert({
          target_type: 'video',
          target_id: progressId,
          admin_username: session.username,
          decision: decision,
          comment: feedback || null
        }, { onConflict: 'target_type,target_id,admin_username' });
        if (voteRes.error) console.warn('[recordDecision] approvals upsert gagal:', voteRes.error.message);
      } catch (e) {
        console.warn('[recordDecision] approvals upsert error:', e);
      }
    }

    // 2) Insert history row (snapshot)
    const histId = 'h-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    const adminName = profile.display_name || profile.username;
    const insRes = await sb.from('history').insert({
      id: histId,
      progress_id: progressId,
      kreator: item.kreator,
      title: item.title,
      brand: item.brand,
      status: newStatus,
      link: item.video_url || (item.video_storage_path ? '[storage] ' + item.video_storage_path : ''),
      admin: adminName,
      feedback: feedback || '',
      reviewed_at: new Date().toISOString()
    });
    if (insRes.error) {
      console.warn('[recordDecision] history insert gagal', insRes.error);
      // Lanjut, status utama sudah terupdate
    }

    // 3) Approve → auto-create/sync baris fee (status pending, nominal dari brief/default).
    //    Fee priority: fields.fee (override) > brief.fee > DEFAULT_FEE.
    //    Kalau baris payment buat video ini UDAH ADA & statusnya masih 'pending' (belum
    //    dibayar), fee-nya di-SYNC ke nilai terbaru — biar kalau admin baru isi/benerin
    //    fee brief SETELAH video sempat di-approve duluan (jadi kepalang kepake DEFAULT_FEE),
    //    koreksinya ke-apply begitu video di-approve ulang (mis. abis siklus revisi).
    //    Kalau statusnya udah 'paid' (duit UDAH ditransfer), fee-nya TIDAK disentuh sama
    //    sekali — biar catatan pembayaran yang udah beneran jalan gak keubah-ubah.
    if (decision === 'approve') {
      const fee = resolveFeeForItem(item, null);
      const payId = 'pay-' + progressId;
      const existing = (data.payments || []).find(p => p.id === payId);
      if (existing && existing.status === 'paid') {
        // udah lunas — jangan sentuh fee sama sekali, biarin apa adanya
      } else {
        const payRes = await sb.from('payments').upsert({
          id: payId,
          kreator: item.kreator,
          video_title: item.title,
          brand: item.brand,
          fee,
          status: 'pending',
          submitted_at: existing ? existing.submitted_at : new Date().toISOString(),
          note: existing ? (existing.note || '') : ''
        }, { onConflict: 'id' });
        if (payRes.error) {
          console.warn('[recordDecision] payment upsert gagal', payRes.error);
          // Lanjut, status utama sudah terupdate
        }
      }

      // 3b) Approve → supersede video LAIN untuk brief & kreator yang sama.
      //      Aturan: satu brief = satu video. Begitu satu video di-approve, video
      //      lain di brief itu (submission ulang / revisi yang masih nunggu) jadi
      //      basi — tandai 'superseded' supaya gak nongol di antrian review dan
      //      gak bikin 2 payment untuk 1 brief.
      if (decision === 'approve' && item.brief_id) {
        const siblings = (data.progress || []).filter(p =>
          p.brief_id === item.brief_id &&
          p.kreator === item.kreator &&
          p.id !== progressId &&
          p.status !== 'superseded' &&
          p.status !== 'approved' &&
          p.status !== 'selesai'
        );
        if (siblings.length) {
          const supRes = await sb.from('progress')
            .update({ status: 'superseded' })
            .in('id', siblings.map(p => p.id));
          if (supRes.error) {
            console.warn('[recordDecision] supersede sibling gagal:', supRes.error.message);
          } else {
            console.log('[recordDecision] supersede', siblings.length, 'video sibling untuk brief', item.brief_id);
          }
        }
      }
    }

    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
      detail: { type: 'decision', progressId, decision, newStatus }
    }));
    return true;
  }
  function approveProgress(id, feedback)        { return recordDecision(id, 'approve',  feedback); }
  function rejectProgress(id, feedback)         { return recordDecision(id, 'reject',   feedback); }
  function requestRevision(id, feedback)        { return recordDecision(id, 'revision', feedback); }

  // ---- action: create brief ----
  async function createBrief({ brand, title, meta, deadline, fee, assignedTo, referenceLinks }) {
    const id = 'brief-' + brand.toLowerCase().replace(/\s+/g, '-') + '-' + Date.now().toString(36);
    const insRes = await sb.from('briefs').insert({
      id, brand, title, meta: meta || '', deadline: deadline || '—',
      fee: (fee === '' || fee == null) ? null : (Number(fee) || 0),
      assigned_to: assignedTo || null,
      // Link video referensi (acuan buat kreator). PENTING: kolom ini harus ada di
      // database — jalankan supabase/add-reference-links.sql dulu, kalau belum ada
      // insert ini bakal error "column reference_links does not exist".
      reference_links: normalizeRefLinks(referenceLinks)
    });
    if (insRes.error) throw new Error('Buat brief gagal: ' + insRes.error.message);
    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
      detail: { type: 'brief-create', id }
    }));
    return id;
  }
  async function deleteBrief(id) {
    const delRes = await sb.from('briefs').delete().eq('id', id);
    if (delRes.error) throw new Error('Hapus brief gagal: ' + delRes.error.message);
    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
      detail: { type: 'brief-delete', id }
    }));
  }
  async function updateProgress(id, fields) {
    const updRes = await sb.from('progress').update(Object.assign({
      updated_at: new Date().toISOString()
    }, fields)).eq('id', id);
    if (updRes.error) throw new Error('Update progress gagal: ' + updRes.error.message);

    // Auto-create/sync payment row kalau status final 'approved'/'selesai'
    // (sama pattern dengan recordDecision di single-admin flow, tapi dipanggil
    // setelah vote quorum updateProgress). Tanpa ini, payment ga muncul
    // di Fee panel setelah video di-approve via multi-admin vote.
    // Fee di-sync ke nilai terbaru kalau masih 'pending'; kalau udah 'paid', gak disentuh.
    if (fields && (fields.status === 'approved' || fields.status === 'selesai')) {
      // Ambil progress row buat dapet kreator/title/brand
      const item = data.progress.find(p => p.id === id);
      if (item) {
        const payId = 'pay-' + id;
        const fee = resolveFeeForItem(item, fields.fee);
        const existing = (data.payments || []).find(p => p.id === payId);
        if (!(existing && existing.status === 'paid')) {
          const payRes = await sb.from('payments').upsert({
            id: payId,
            kreator: item.kreator,
            video_title: item.title,
            brand: item.brand,
            fee,
            status: 'pending',
            submitted_at: existing ? existing.submitted_at : new Date().toISOString(),
            note: existing ? (existing.note || '') : ''
          }, { onConflict: 'id' });
          if (payRes.error) {
            console.warn('[updateProgress] payment auto-create gagal', payRes.error);
          }
        }
      }
    }

    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
      detail: { type: 'progress-update', id, fields }
    }));
    return updRes.data;
  }

  async function updateScript(briefId, kreator, fields) {
    // brief_scripts: unique(brief_id, kreator) — update by composite key
    const updRes = await sb.from('brief_scripts').update(fields)
      .eq('brief_id', briefId).eq('kreator', kreator);
    if (updRes.error) throw new Error('Update script status gagal: ' + updRes.error.message);
    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
      detail: { type: 'script-update', briefId, kreator, fields }
    }));
  }
  async function createScriptForKreator(briefId, kreator, fields) {
    // Admin pre-populate script untuk kreator tertentu (brief_scripts admin INSERT policy).
    // Upsert supaya kalau kreator sudah pernah bikin script, admin edit dia overwrite.
    const payload = {
      brief_id: briefId,
      kreator,
      script: fields.script || '',
      status: fields.status || 'draft'
    };
    const res = await sb.from('brief_scripts').upsert(payload, { onConflict: 'brief_id,kreator' }).select();
    if (res.error) throw new Error('Buat script gagal: ' + res.error.message);
    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
      detail: { type: 'script-update', briefId, kreator, fields }
    }));
    return res.data[0];
  }

  // ---- script_library (fitur Library / Kalender Konten) ----

  // "2026-10-22" → "22 Oktober 2026" (format yang dipake kolom briefs.deadline).
  // Dipakai buat fallback: kalau admin assign script dari library tanpa ngisi field deadline,
  // tanggal jadwal library-nya otomatis jadi deadline brief biar kreator langsung liat tanggalnya.
  const ID_MONTHS_LONG = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
  function isoToDateId(iso) {
    if (!iso) return null;
    const m = String(iso).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return null;
    const mon = ID_MONTHS_LONG[Number(m[2]) - 1];
    if (!mon) return null;
    return `${Number(m[3])} ${mon} ${m[1]}`;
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

  // Normalisasi daftar link referensi: pecah per baris (kalau string), bersihkan,
  // buang yang kosong, buang duplikat.
  function normalizeRefLinks(input) {
    if (!input) return [];
    const raw = Array.isArray(input)
      ? input
      : String(input).split(/\r?\n/);
    const seen = new Set();
    const out = [];
    raw.forEach(v => {
      const s = cleanRefLink(v);
      if (!s || seen.has(s)) return;
      seen.add(s);
      out.push(s);
    });
    return out;
  }

  async function createLibraryScript(fields) {
    const id = 'lib-' + (fields.brand || 'brand').toLowerCase().replace(/\s+/g, '-') + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const payload = {
      id,
      ref_number: fields.refNumber || null,
      script_number: fields.scriptNumber || null,
      brand: fields.brand,
      usp: fields.usp || '',
      funnel_stage: fields.funnelStage || '',
      brief_text: fields.briefText || '',
      brand_guideline_url: fields.brandGuidelineUrl || '',
      voucher_code: fields.voucherCode || '',
      // Link video referensi (acuan buat kreator) — array of URL, 1 per baris di form.
      reference_links: normalizeRefLinks(fields.referenceLinks),
      content: fields.content || '',
      scheduled_date: fields.scheduledDate || null,
      status: 'unassigned'
    };
    const res = await sb.from('script_library').insert(payload).select();
    if (res.error) throw new Error('Buat script library gagal: ' + res.error.message);
    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', { detail: { type: 'library-create', id } }));
    return id;
  }

  async function scheduleLibraryScript(id, scheduledDate) {
    // scheduledDate: 'YYYY-MM-DD' atau null (buat "unschedule" — balikin ke pool belum dijadwalkan)
    const res = await sb.from('script_library').update({ scheduled_date: scheduledDate || null }).eq('id', id);
    if (res.error) throw new Error('Set jadwal gagal: ' + res.error.message);
    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', { detail: { type: 'library-schedule', id, scheduledDate } }));
  }

  async function assignLibraryScript(id, { kreator, deadline, fee, referenceLinks }) {
    // 1) Ambil data script library-nya
    const item = (data.library || []).find(l => l.id === id);
    if (!item) throw new Error('Script library tidak ditemukan: ' + id);
    if (item.status === 'assigned') throw new Error('Script ini udah pernah di-assign sebelumnya.');
    if (!kreator) throw new Error('Pilih kreator dulu.');

    // 2) Bikin brief beneran (masuk ke alur Brief & script kreator yang biasa)
    const title = 'Script ' + (item.script_number || item.ref_number || '') + (item.usp ? ' — ' + item.usp : '');
    const meta = item.brief_text || '';
    // Deadline: utamakan yang admin isi di form. Kalau kosong, fallback ke tanggal jadwal
    // library — jadi tanggal yang udah di-set di kalender langsung kebawa ke brief kreator.
    const effectiveDeadline = deadline || isoToDateId(item.scheduled_date) || '—';
    // Link video referensi ikut kebawa ke brief — kreator langsung liat acuannya.
    // Kalau form assign punya isinya, itu yang menang (override); kalau kosong,
    // pake yang tersimpan di library.
    const effectiveRefs = normalizeRefLinks(
      referenceLinks && referenceLinks.length ? referenceLinks : item.reference_links
    );
    const briefId = await createBrief({
      brand: item.brand,
      title: title.trim() || ('Script ' + item.id),
      meta,
      deadline: effectiveDeadline,
      fee: fee,
      assignedTo: kreator,
      referenceLinks: effectiveRefs
    });

    // 3) Pre-isi script draft-nya langsung dari library — kreator tinggal refine & upload
    if (item.content) {
      try {
        await createScriptForKreator(briefId, kreator, { script: item.content, status: 'draft' });
      } catch (err) {
        console.warn('[assignLibraryScript] gagal pre-isi script', err);
        // Brief tetap kebuat walau pre-isi script gagal — kreator masih bisa nulis manual
      }
    }

    // 4) Tandai item library ini "assigned", link ke brief-nya
    const updRes = await sb.from('script_library').update({
      status: 'assigned', assigned_to: kreator, brief_id: briefId
    }).eq('id', id);
    if (updRes.error) throw new Error('Update status library gagal: ' + updRes.error.message);

    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', { detail: { type: 'library-assign', id, briefId, kreator } }));
    return briefId;
  }

  // Reassign untuk item library yang udah assigned — update assigned_to di kedua sisi (library
  // row + brief yang udah ke-link), JANGAN bikin brief baru. Brief yatim lama tetap ada tapi
  // udah gak ke-link ke script library ini lagi (cuma admin yang bisa liat lewat brief detail).
  async function reassignLibraryScript(id, { kreator, deadline, fee, referenceLinks }) {
    const item = (data.library || []).find(l => l.id === id);
    if (!item) throw new Error('Script library tidak ditemukan: ' + id);
    if (item.status !== 'assigned') throw new Error('Cuma bisa reassign item yang udah assigned.');
    if (!kreator) throw new Error('Pilih kreator dulu.');

    // 1) Update row library: assigned_to baru, brief_id tetap (brief-nya gak ke-ganti)
    const libUpd = await sb.from('script_library').update({ assigned_to: kreator }).eq('id', id);
    if (libUpd.error) throw new Error('Update library gagal: ' + libUpd.error.message);

    // 2) Update brief yang ke-link dari library ini — assigned_to + deadline/fee kalo diubah
    if (item.brief_id) {
      const briefFields = { assigned_to: kreator };
      // Sama kayak assign: form kosong → fallback ke jadwal library, biar deadline lama yang
      // masih '—' keisi tanggalnya otomatis pas reassign.
      const libDate = isoToDateId(item.scheduled_date);
      if (deadline != null && deadline !== '' && deadline !== '—') briefFields.deadline = deadline;
      else if (libDate) briefFields.deadline = libDate;
      if (fee != null && fee !== '' && !(Number.isNaN(Number(fee)))) briefFields.fee = Number(fee);
      // Link referensi: kalau library punya, terusin ke brief (biar brief lama yang
      // belum punya referensi ikut keisi). Kalau form reassign punya isinya, itu yang menang.
      const libRefs = normalizeRefLinks(item.reference_links);
      const newRefs = referenceLinks != null ? normalizeRefLinks(referenceLinks) : null;
      if (newRefs && newRefs.length) briefFields.reference_links = newRefs;
      else if (libRefs.length) briefFields.reference_links = libRefs;
      const briefUpd = await sb.from('briefs').update(briefFields).eq('id', item.brief_id);
      if (briefUpd.error) {
        console.warn('[reassignLibraryScript] update brief gagal', briefUpd.error);
        // Lanjut — library udah ke-update. Admin bisa re-edit brief di brief detail.
      }
    }

    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
      detail: { type: 'library-reassign', id, briefId: item.brief_id, kreator }
    }));
    return item.brief_id || null;
  }

  async function deleteLibraryScript(id) {
    const res = await sb.from('script_library').delete().eq('id', id);
    if (res.error) throw new Error('Hapus script library gagal: ' + res.error.message);
    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', { detail: { type: 'library-delete', id } }));
  }

  async function updateLibraryScript(id, fields) {
    // fields bisa berisi: content, brand_guideline_url, voucher_code, usp, brief_text, funnel_stage, ref_number, reference_links
    // Catatan: kalau item ini UDAH di-assign (brief_id udah ada), edit di sini cuma ngubah
    // record library-nya aja — brief & script yang udah kebuat sebelumnya TIDAK ikut ke-update
    // otomatis (itu udah jadi record terpisah punya kreator).
    const payload = Object.assign({}, fields);
    if ('reference_links' in payload) payload.reference_links = normalizeRefLinks(payload.reference_links);
    const res = await sb.from('script_library').update(payload).eq('id', id);
    if (res.error) throw new Error('Update script library gagal: ' + res.error.message);

    // Pengecualian untuk reference_links: kalau item ini SUDAH di-assign (brief-nya udah
    // kebuat), link referensinya ikut disinkron ke brief. Tanpa ini, admin yang nambah
    // referensi SETELAH assign nggak akan sampai ke kreator — padahal itu use case
    // paling sering (assign dulu, Referensi menyusul).
    // Field lain (content, dll) tetap TIDAK ikut — itu udah jadi record terpisah
    // punya kreator dan diubah lewat brief detail.
    if ('reference_links' in payload) {
      const item = (data.library || []).find(l => l.id === id);
      if (item && item.brief_id) {
        const briefUpd = await sb.from('briefs')
          .update({ reference_links: payload.reference_links })
          .eq('id', item.brief_id);
        if (briefUpd.error) {
          console.warn('[updateLibraryScript] sync reference_links ke brief gagal:', briefUpd.error.message);
        }
      }
    }
    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', { detail: { type: 'library-update', id, fields } }));
  }
  async function updateBrief(id, fields) {
    const updRes = await sb.from('briefs').update(fields).eq('id', id);
    if (updRes.error) throw new Error('Update brief gagal: ' + updRes.error.message);
    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
      detail: { type: 'brief-update', id, fields }
    }));
    return updRes.data;
  }

  // ---- action: payment ----
  async function updatePayment(id, fields) {
    // finance-only kalau mau mark paid; edit fee nominal tanpa ubah status boleh semua admin
    if (fields && fields.status === 'paid' && !(session && session.isFinance)) {
      throw new Error('Akses ditolak: cuma finance (Putri) yang boleh tandai lunas');
    }
    const updRes = await sb.from('payments').update(fields).eq('id', id);
    if (updRes.error) throw new Error('Update payment gagal: ' + updRes.error.message);

    // Kalau baru di-mark paid → auto-transition progress.status ke 'selesai'
    // + insert history row biar kreator ngeliat flow jelas: approve → paid → selesai
    if (fields && fields.status === 'paid') {
      const payRow = data.payments.find(p => p.id === id);
      if (payRow) {
        const progressId = payRow.id.replace(/^pay-/, '');
        const progRow = data.progress.find(p => p.id === progressId);
        if (progRow && progRow.status !== 'selesai' && progRow.status !== 'rejected') {
          const progUpd = await sb.from('progress').update({
            status: 'selesai',
            updated_at: new Date().toISOString()
          }).eq('id', progressId);
          if (progUpd.error) console.warn('[updatePayment] progress update gagal', progUpd.error);
          const histId = 'h-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
          const adminName = session.displayName || session.username;
          await sb.from('history').insert({
            id: histId,
            progress_id: progressId,
            kreator: progRow.kreator,
            title: progRow.title,
            brand: progRow.brand,
            status: 'selesai',
            link: progRow.video_url || (progRow.video_storage_path ? '[storage] ' + progRow.video_storage_path : ''),
            admin: adminName,
            feedback: 'Pembayaran lunas — fee ' + (Number(payRow.fee) || 0).toLocaleString('id-ID') + ' udah ditransfer.',
            reviewed_at: new Date().toISOString()
          });
        }
      }
    }

    await refresh();
    document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
      detail: { type: 'payment', id, fields }
    }));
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

  // ---- sign out ----
  async function handleSignOut(e) {
    if (e) e.preventDefault();
    try { await sb.auth.signOut(); } catch (_) {}
    // Supabase Auth auto-clear session token; ga perlu localStorage
    window.location.href = 'screens-login.html';
  }

  // ---- fmtDate: format deadline/tanggal jadi DD/MM/YYYY, ringkas & konsisten di semua halaman ----
  // Deadline brief disimpan sebagai teks bebas dari input admin — bisa "13 Agustus 2026" (dengan
  // tahun), "13 Agustus" (tanpa tahun, di-asumsikan tahun berjalan), ISO string ("2026-08-13..."),
  // atau format lain yang masih bisa di-parse Date native. Kalau semua gagal, balikin teks aslinya
  // apa adanya (jangan nebak-nebak / jangan rusak data yang ga dikenali).
  const ID_MONTHS = {
    januari: 1, februari: 2, maret: 3, april: 4, mei: 5, juni: 6,
    juli: 7, agustus: 8, september: 9, oktober: 10, november: 11, desember: 12
  };
  function fmtDate(str) {
    if (!str || str === '—') return '—';
    const s = String(str).trim();
    const pad = (n) => String(n).padStart(2, '0');
    // "13 Agustus 2026" (dengan tahun)
    let m = s.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
    if (m) {
      const mon = ID_MONTHS[m[2].toLowerCase()];
      if (mon) return `${pad(m[1])}/${pad(mon)}/${m[3]}`;
    }
    // "13 Agustus" (tanpa tahun) — asumsikan tahun berjalan
    m = s.match(/^(\d{1,2})\s+([A-Za-z]+)$/);
    if (m) {
      const mon = ID_MONTHS[m[2].toLowerCase()];
      if (mon) return `${pad(m[1])}/${pad(mon)}/${new Date().getFullYear()}`;
    }
    // ISO "2026-08-13" atau "2026-08-13T..."
    m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[3]}/${m[2]}/${m[1]}`;
    // fallback: coba Date native parse (mis. "Aug 13, 2026")
    const d = new Date(s);
    if (!isNaN(d.getTime())) return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
    return s; // format ga dikenali → tampilkan apa adanya
  }

  // ---- expose API ----
  const A = {
    sb,
    session: { ...session, role: 'admin', displayName: profile.display_name || session.displayName },
    profile,
    data,
    refresh,
    approveProgress,
    rejectProgress,
    requestRevision,
    createBrief,
    deleteBrief,
    updateScript,
    createScriptForKreator,
    createLibraryScript,
    scheduleLibraryScript,
    assignLibraryScript,
    reassignLibraryScript,
    updateLibraryScript,
    deleteLibraryScript,
    updateProgress,
    updateBrief,
    updatePayment,
    castVote,
    voteCounts,
    myVote,
    quorumReached,
    finalDecision,
    APPROVAL_QUORUM,
    TOTAL_ADMINS,
    BRAND_QUORUM,
    BRAND_TOTAL_ADMINS,
    getBrandQuorum,
    getBrandTotalAdmins,
    // Progress row yang masih "aktif" — yang statusnya 'superseded' (versi video
    // lama yang udah diganti revisi) harus disembunyiin dari semua list/count.
    activeProgress: () => (data.progress || []).filter(p => p.status !== 'superseded'),
    // Bersihin link referensi (buang param tracking IG/GA + pastikan ada scheme).
    cleanRefLink,
    getProofs,
    uploadPaymentProof,
    deletePaymentProof,
    getProofDownloadUrl,
    showToast,
    handleSignOut,
    hydrateProfile,
    fmtDate,
    // finance-only gate (Putri) — upload/mark-paid/hapus bukti bayar
    isFinance: () => !!(session && session.isFinance),
    isSuperAdmin: () => !!(session && session.isSuperAdmin),
    brandAccess: () => (session && session.brandAccess) || []
  };
  window.AdminApp = A;

  // ---- hydrate profile UI dari session (replace hardcoded "Mira R." defaults) ----
  function hydrateProfile() {
    if (!session || !session.displayName) return;
    const initials = (session.displayName || session.username || '?')
      .split(/\s+/).map(w => w[0]).join('').substring(0, 2).toUpperCase();
    // Brand badge di topbar: kalau admin brand (bukan super admin), tunjuk brand-nya
    const _bb = document.getElementById('brand-badge');
    if (_bb) {
      if (session.isSuperAdmin) {
        _bb.style.display = 'none';
      } else if (session.brandAccess && session.brandAccess.length > 0) {
        _bb.textContent = session.brandAccess.join(' · ');
        _bb.style.display = '';
      } else {
        _bb.style.display = 'none';
      }
    }
    const _tm = document.getElementById('profile-trigger-meta');
    if (_tm) _tm.textContent = 'Admin · ' + (session.displayName || session.username);
    const _av = document.getElementById('profile-trigger-avatar');
    if (_av) _av.textContent = initials;
    const _dn = document.getElementById('profile-dropdown-name');
    if (_dn) _dn.textContent = session.displayName || session.username;
    const _de = document.getElementById('profile-dropdown-email');
    if (_de) _de.textContent = session.userEmail || '';
    const _pca = document.getElementById('profile-card-avatar');
    if (_pca) _pca.textContent = initials;
    const _pcn = document.getElementById('profile-card-name');
    if (_pcn) _pcn.textContent = session.displayName || session.username;
    const _pce = document.getElementById('profile-card-email');
    if (_pce) _pce.textContent = session.userEmail || '';
    const _an = document.getElementById('admin-name');
    if (_an && !_an.value) _an.value = session.displayName || session.username || '';
    const _ae = document.getElementById('admin-email');
    if (_ae && !_ae.value) _ae.value = session.userEmail || '';
    const _lm = document.getElementById('login-as-meta');
    if (_lm) _lm.textContent = (session.displayName || '—') + ' · ' + (session.userEmail || '—');
  }

  // ---- first refresh ----
  try {
    await refresh();
    console.log('[admin-common] refresh ok:', {
      briefs: data.briefs.length,
      progress: data.progress.length,
      history: data.history.length,
      payments: data.payments.length,
      profiles: data.profiles.length,
      approvals: data.approvals.length
    });
  } catch (e) {
    console.error('[admin-common] refresh gagal', e);
    showToast('Gagal memuat data. Refresh halaman untuk coba lagi.', 'error');
  }

  // ---- realtime subscription: approvals ----
  // Semua admin di-broadcast perubahan approvals (insert/update/delete).
  // Trigger re-fetch + dispatch event supaya UI counter update live.
  try {
    const channel = sb.channel('approvals_admin')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'approvals' },
        async (payload) => {
          console.log('[admin-realtime] approval change:', payload.eventType, payload.new || payload.old);
          await refresh();
          const ev = payload.new || payload.old;
          document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
            detail: { type: 'vote', targetType: ev.target_type, targetId: ev.target_id, source: 'realtime' }
          }));
        }
      )
      .subscribe((status) => {
        console.log('[admin-realtime] approvals status:', status);
      });
    window.addEventListener('beforeunload', () => {
      try { sb.removeChannel(channel); } catch (_) {}
    });
  } catch (e) {
    console.error('[admin-realtime] approvals subscription error:', e);
  }

  // ---- realtime subscription: payment_proofs ----
  try {
    const proofsChannel = sb.channel('payment_proofs_admin')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'payment_proofs' },
        async (payload) => {
          console.log('[admin-realtime] proof change:', payload.eventType, payload.new || payload.old);
          await refresh();
          const ev = payload.new || payload.old;
          if (ev) {
            document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
              detail: { type: payload.eventType === 'DELETE' ? 'proof-delete' : 'proof-upload', paymentId: ev.payment_id, source: 'realtime' }
            }));
          }
        }
      )
      .subscribe((status) => {
        console.log('[admin-realtime] payment_proofs status:', status);
      });
    window.addEventListener('beforeunload', () => {
      try { sb.removeChannel(proofsChannel); } catch (_) {}
    });
  } catch (e) {
    console.error('[admin-realtime] payment_proofs subscription error:', e);
  }

  // ---- realtime subscription: profiles (kreator/admin baru auto-refresh) ----
  // Kalo ada kreator baru signup (via screens-signup.html) atau admin baru dibuat,
  // dashboard admin auto-refresh biar langsung kelihatan (gak perlu manual reload).
  try {
    const profilesChannel = sb.channel('profiles_admin')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'profiles' },
        async (payload) => {
          console.log('[admin-realtime] profile change:', payload.eventType, payload.new?.username || payload.old?.username);
          await refresh();
          document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
            detail: { type: 'profile-' + payload.eventType.toLowerCase(), source: 'realtime' }
          }));
        }
      )
      .subscribe((status) => {
        console.log('[admin-realtime] profiles status:', status);
      });
    window.addEventListener('beforeunload', () => {
      try { sb.removeChannel(profilesChannel); } catch (_) {}
    });
  } catch (e) {
    console.error('[admin-realtime] profiles subscription error:', e);
  }

  // ---- realtime subscription: briefs (admin lain lihat brief baru setelah dibuat) ----
  try {
    const briefsAdminChannel = sb.channel('briefs_admin')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'briefs' },
        async (payload) => {
          console.log('[admin-realtime] brief change:', payload.eventType);
          await refresh();
          document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
            detail: { type: 'brief-' + payload.eventType.toLowerCase(), briefId: (payload.new || payload.old).id, source: 'realtime' }
          }));
        }
      )
      .subscribe((status) => {
        console.log('[admin-realtime] briefs_admin status:', status);
      });
    window.addEventListener('beforeunload', () => {
      try { sb.removeChannel(briefsAdminChannel); } catch (_) {}
    });
  } catch (e) {
    console.error('[admin-realtime] briefs_admin subscription error:', e);
  }

  // ---- realtime subscription: progress (auto-notif WA saat video approved) ----
  // Deteksi transition ke status 'approved' atau 'selesai' → dispatch custom
  // event supaya admin page bisa trigger modal wa.notif otomatis. Cuma works
  // kalau ada admin tab terbuka (partial auto — gak perlu provider).
  try {
    const progressChannel = sb.channel('progress_admin')
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'progress' },
        async (payload) => {
          const newRow = payload.new;
          const oldRow = payload.old;
          // Trigger cuma kalau status transition ke 'approved' atau 'selesai'
          if ((newRow.status === 'approved' || newRow.status === 'selesai')
              && oldRow && oldRow.status !== newRow.status) {
            console.log('[admin-realtime] video approved:', newRow.id, newRow.status);
            // Refresh data biar profiles terbaru juga ke-pull
            await refresh();
            // Dispatch custom event — admin page (yang lagi aktif) handle notif
            document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
              detail: {
                type: 'video-approved',
                progressId: newRow.id,
                kreator: newRow.kreator,
                title: newRow.title,
                status: newRow.status
              }
            }));
          }
        }
      )
      .subscribe((status) => {
        console.log('[admin-realtime] progress status:', status);
      });
    window.addEventListener('beforeunload', () => {
      try { sb.removeChannel(progressChannel); } catch (_) {}
    });
  } catch (e) {
    console.error('[admin-realtime] progress subscription error:', e);
  }

  // ---- hydrate profile UI (ganti hardcoded "Mira R." defaults dari HTML) ----
  // Dijalankan setelah adminapp:ready supaya DOM element sudah siap di-parse.
  hydrateProfile();
  // Re-hydrate setelah data-changed event (mis. profile update dari settings)
  document.addEventListener('adminapp:data-changed', () => {
    setTimeout(hydrateProfile, 0);
  });

  // ---- auto-backfill deadline dari jadwal library (sudah ke-assign sebelumnya) ----
  //
  // Kenapa perlu: sebelum 2026-10-22, assignLibraryScript() cuma ngeirim deadline dari
  // form "Tanggal / deadline". Kalau form kosong padahal library item punya scheduled_date,
  // brief ke-create dengan deadline '—' → kreator nggak liat tanggal. Fix assign/reassign
  // sekarang sudah fallback, tapi brief yang SUDAH ke-create nggak ikut ke-backfill.
  //
  // Cara kerja: cari brief yang (a) linked ke script_library item via brief_id,
  // (b) library item punya scheduled_date, (c) brief.deadline masih kosong/'—'.
  // Yang kena di-UPDATE deadline-nya. Idempotent — kalau dijalankan lagi, filter (c)
  // bikin 0 baris, jadi nggak ada write berulang.
  try {
    const missing = [];
    for (const lib of (data.library || [])) {
      if (!lib.brief_id || !lib.scheduled_date) continue;
      const brief = (data.briefs || []).find(b => b.id === lib.brief_id);
      if (!brief) continue;
      if (brief.deadline != null && String(brief.deadline).trim() !== '' && brief.deadline !== '—') continue;
      const iso = isoToDateId(lib.scheduled_date);
      if (iso) missing.push({ id: brief.id, deadline: iso });
    }
    if (missing.length) {
      console.log('[admin-common] auto-backfill deadline:', missing.length, 'brief');
      // Jalankan paralel; gagal di-swalllow biar nggak nge-block halaman.
      await Promise.all(missing.map(m =>
        sb.from('briefs').update({ deadline: m.deadline }).eq('id', m.id)
          .then(res => { if (res.error) console.warn('[auto-backfill] gagal', m.id, res.error.message); })
          .catch(err => console.warn('[auto-backfill] error', m.id, err))
      ));
      // Refresh sekali biar A.data.briefs konsisten dengan yang baru ditulis —
      // halaman yang nge-render dari cache nggak akan lihat deadline lama.
      await refresh();
      document.dispatchEvent(new CustomEvent('adminapp:data-changed', {
        detail: { type: 'brief-deadline-backfill', count: missing.length }
      }));
    } else {
      console.log('[admin-common] auto-backfill deadline: tidak ada yang perlu di-backfill');
    }
  } catch (e) {
    console.warn('[admin-common] auto-backfill deadline gagal:', e);
  }

  document.dispatchEvent(new CustomEvent('adminapp:ready', { detail: { data } }));
})();
