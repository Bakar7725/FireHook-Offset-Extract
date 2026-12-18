/* FireHawk Panels - Bones & Offset Finder (clean local clone)
   Fully client-side reimplementation: dump.cs parser + local catalogue
   resolver (bones / core offsets / patches) + optional libil2cpp.so
   ELF parser for InitBase decoding and Scan-AOB extraction. */
(function () {
  'use strict';

  /* ---------------- helpers ---------------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    if (s === null || s === undefined) return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }
  function cleanClassName(h) {
    if (!h) return 'Global';
    let s = String(h).replace(/^(public|internal|private|protected|static|\s)+class\s+/i, '');
    if (s.includes(':')) s = s.split(':')[0].trim();
    if (s.includes('//')) s = s.split('//')[0].trim();
    return s.trim() || String(h);
  }
  // Base-class names from a class header line, e.g.
  // "public class Player : AttackableEntity, Foo // TypeDefIndex: 1"
  // -> ['AttackableEntity', 'Foo']. Commas inside <...> are preserved.
  function parseBases(header) {
    const s = String(header || '');
    const ci = s.indexOf(':');
    if (ci < 0) return [];
    const rest = s.slice(ci + 1).split('//')[0];
    const out = [];
    let depth = 0, cur = '';
    for (const ch of rest) {
      if (ch === '<') depth++;
      else if (ch === '>') depth = Math.max(0, depth - 1);
      if (ch === ',' && depth === 0) { if (cur.trim()) out.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }
  function collapseWs(s) { return s ? String(s).trim().split(/\s+/).join(' ') : ''; }
  // Force a flat copy of a sliced string. Retained slices (search index,
  // result entries) would otherwise keep the entire ~140MB dump text
  // alive for the whole session; normalize() copies in V8 and is a no-op
  // semantically for the ASCII content of a dump.
  function flatStr(s) {
    return (typeof s === 'string' && s.length > 13) ? s.normalize() : s;
  }
  function hexToDec(h) { const n = parseInt(h, 16); return isNaN(n) ? 0 : n; }
  function decToHex(n, pad) {
    let s = '0x' + (n >>> 0).toString(16).toUpperCase();
    if (pad) s = '0x' + (n >>> 0).toString(16).toUpperCase().padStart(pad, '0');
    return s;
  }
  function storeGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function storeSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

  const CANDIDATE_FIELD_CLASSES = ["AttackableEntity", "MatchGame", "ReplicationEntity", "PlayerAttributes", "CameraControllerBase", "WeaponGunFeelProfileData", "WeaponRecoil", "GameFacade", "Entity", "PlayerNetwork", "BaseProfileInfo", "UserControlHandler", "UserControlAxisData", "Avatar", "UMAData"];
  const CANDIDATE_METHOD_CLASSES = ["GameSettingData", "GameFacade", "UIModelRole", "PlayerAttributes", "UGCAttachmentRepItem", "UIModelUser", "UIHudPreparationTimerController", "UIModelGroup", "UIFrontEndScene", "UIModelMatch", "UIHudReplayMatchIDController", "MobileReplayManager", "EventLogger", "UIHudUserIDController", "GameConfig", "Camera", "AvatarWardrobeData"];

  const state = {
    dumpFile: null, soFile: null, soElf: null, unityFile: null, unityElf: null, parsedResult: null,
    activeTab: 'tabBones', activeLang: 'cpp', filterQuery: '',
    dumpTextCache: null, dumpReading: false, searchIndex: []
  };

  /* ---------------- dom refs ---------------- */
  const el = {};
  ['dropDump','dropSo','dumpBadge','soBadge','dumpTitle','dumpDesc','soTitle','soDesc','fileDumpInput','fileSoInput','btnViewMatrix','vmPopup','vmDrop','vmFileInput','vmDropTitle','vmDropDesc','vmStatus','vmResults','vmProj','vmView','vmCopyProj','vmCopyView','vmClose','calcX','calcY','calcZ','calcResult','calcCopy',
   'versionSelect','btnAnalyze','progressWrapper','progressBar','progressText','progressPercent','headerArch','headerItems',
   'footerStatusText','statusDot','badgeBones','badgeCore','badgePatches','badgeBypass','bonesTbody','coreTbody','patchesTbody',
   'bypassTbody','searchTbody','codeOutput','filterInput','customSearchQuery','btnRunSearch','toast','toastMessage',
   'scanLengthSelect','customByteInput','btnQuickSaveTxt','btnCopyGenerated','btnDownloadGenerated']
    .forEach(id => { el[id] = $(id); });

  function toast(msg) {
    if (!el.toastMessage || !el.toast) return;
    el.toastMessage.textContent = msg;
    el.toast.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.toast.classList.remove('show'), 2200);
  }
  function copyText(txt, label) {
    if (!txt) return;
    const done = () => toast((label || 'Copied') + ': ' + (txt.length > 28 ? txt.slice(0, 25) + '...' : txt));
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(done).catch(() => fallbackCopy(txt, done));
    } else fallbackCopy(txt, done);
  }
  function fallbackCopy(txt, done) {
    const ta = document.createElement('textarea');
    ta.value = txt; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta); done && done();
  }
  function setProgress(pct, text) {
    if (el.progressWrapper) el.progressWrapper.classList.add('active');
    if (el.progressBar) el.progressBar.style.width = pct + '%';
    if (el.progressPercent) el.progressPercent.textContent = Math.round(pct) + '%';
    if (text && el.progressText) el.progressText.textContent = text;
  }
  function hideProgress() {
    if (el.progressWrapper) el.progressWrapper.classList.remove('active');
    if (el.progressBar) el.progressBar.style.width = '0%';
  }
  function getScanLength() {
    const sel = el.scanLengthSelect, cus = el.customByteInput;
    if (sel && sel.value === 'custom') {
      const v = parseInt(cus && cus.value, 10);
      return (!isNaN(v) && v >= 8 && v <= 512) ? v : 64;
    }
    if (sel && sel.value && sel.value !== 'custom') {
      const v = parseInt(sel.value, 10);
      return (!isNaN(v) && v >= 8) ? v : 64;
    }
    if (cus && cus.value) {
      const v = parseInt(cus.value, 10);
      return (!isNaN(v) && v >= 8) ? v : 64;
    }
    return 64;
  }

  /* ---------------- ARM decoders ---------------- */
  // ARM64: ADRP + ADD (immediate) pair -> absolute address
  function decodeAdrpAdd(pc, insn1, insn2) {
    if (((insn1 & 2667577344) >>> 0) !== 2415919104) return null;
    const immLo = (insn1 >>> 29) & 3;
    const immHi = (insn1 >>> 5) & 524287;
    let imm = (immHi << 2) | immLo;
    if (imm & 1048576) imm -= 2097152;
    const page = ((pc & ~4095) + imm * 4096) >>> 0;
    const rd = insn1 & 31;
    if (((insn2 & 4290772992) >>> 0) !== 4181721088) return null;
    // insn2 is an unsigned-offset LDR: the slot address is page + imm12*8
    // (matches the original site's decode exactly).
    const imm12 = (insn2 >>> 10) & 4095;
    const rn = (insn2 >>> 5) & 31;
    if (rd !== rn) return null;
    return (page + imm12 * 8) >>> 0;
  }
  // ARMv7: LDR literal + ADD pc -> absolute address
  function decodeArmv7(base, words) {
    if (!words || words.length < 4) return null;
    for (let i = 0; i < words.length - 1; i++) {
      const w1 = words[i], w2 = words[i + 1];
      if (((w1 >>> 24) & 15) === 5 && ((w1 >>> 16) & 15) === 15 && ((w1 >>> 20) & 1) === 1) {
        const up = (w1 >>> 23) & 1;
        const off = (w1 & 4095);
        const litAddr = base + i * 4 + 8 + (up ? off : -off);
        const idx = Math.floor((litAddr - base) / 4);
        if (idx >= 0 && idx < words.length) {
          const lit = words[idx];
          const rd = (w1 >>> 12) & 15;
          if (((w2 >>> 24) & 15) === 7 && ((w2 >>> 16) & 15) === 15 && ((w2 & 15) === rd)) {
            const res = (base + (i + 1) * 4 + 8 + lit) >>> 0;
            if (res > 16777216) return res;
          }
        }
      }
    }
    return null;
  }
  // Clothes (AvatarWardrobeData TypeInfo slot): locate the PIC
  // LDR+ADD pair in get_EffectForceShow() whose R0 result feeds the
  // following BL (il2cpp_runtime_class_init). The first PIC pair in
  // the prologue loads the init-flag byte, so the BL rule -- not
  // position -- identifies the TypeInfo slot (off_...). The ADD may
  // sit a few instructions after its LDR (e.g. MOV R4,R0 between),
  // and both register and immediate ADD encodings are accepted.
  function decodeWardrobeArmv7(base, words) {
    if (!words || words.length < 4) return null;
    let fallback = null;
    for (let i = 0; i < words.length - 1; i++) {
      const w1 = words[i];
      if (!(((w1 >>> 24) & 15) === 5 && ((w1 >>> 16) & 15) === 15 && ((w1 >>> 20) & 1) === 1)) continue;
      const rd = (w1 >>> 12) & 15;
      const up = (w1 >>> 23) & 1;
      const off = (w1 & 4095);
      const litAddr = base + i * 4 + 8 + (up ? off : -off);
      const idx = Math.floor((litAddr - base) / 4);
      if (idx < 0 || idx >= words.length) continue;
      const lit = words[idx];
      for (let j = i + 1; j <= Math.min(i + 5, words.length - 1); j++) {
        const w2 = words[j];
        const rn = (w2 >>> 16) & 15, rd2 = (w2 >>> 12) & 15, rm = w2 & 15;
        const opcode = (w2 >>> 21) & 15;
        const isAddPc = rn === 15 && rd2 === rd && (
          (((w2 >>> 24) & 15) === 7 && rm === rd) ||                              // LDR Rd,[PC,Rd] (loads the slot value; original site's form)
          (opcode === 4 && ((((w2 >>> 25) & 1) === 0 && ((w2 >>> 4) & 255) === 0 && rm === rd) || // ADD Rd,PC,Rd (register)
                            (((w2 >>> 25) & 1) === 1 && (w2 & 4095) === 0))));    // ADD Rd,PC,#0 (immediate)
        if (!isAddPc) continue;
        const res = (base + j * 4 + 8 + lit) >>> 0;
        if (res <= 16777216) continue;
        let isBL = false;
        for (let k = j + 1; k <= Math.min(j + 4, words.length - 1); k++) {
          const wk = words[k];
          if (((wk >>> 24) & 15) === 11 || ((wk & 0x0FFFFFF0) >>> 0) === 0x012FFF30) { isBL = true; break; } // BL/BLX imm or BLX reg
        }
        if (rd === 0 && isBL) return res;
        if (!fallback && rd === 0) fallback = res;
      }
    }
    return fallback;
  }
  // ARM64 form: ADRP + ADD/LDR pair in X0 feeding a following BL.
  function decodeWardrobeArm64(base, words) {
    if (!words || words.length < 2) return null;
    let fallback = null;
    for (let i = 0; i < words.length - 1; i++) {
      const w1 = words[i], w2 = words[i + 1];
      if (((w1 & 2667577344) >>> 0) !== 2415919104) continue;
      const rd = w1 & 31;
      let target = decodeAdrpAdd(base + i * 4, w1, w2); // ADRP + LDR form
      if (target === null && ((w2 & 0xFF800000) >>> 0) === 0x91000000) { // ADRP + ADD form
        const imm12 = (w2 >>> 10) & 4095;
        const sh = (w2 >>> 22) & 1;
        const rn = (w2 >>> 5) & 31;
        const rd2 = w2 & 31;
        if (rd === rn && rd === rd2) {
          const immLo = (w1 >>> 29) & 3;
          const immHi = (w1 >>> 5) & 524287;
          let imm = (immHi << 2) | immLo;
          if (imm & 1048576) imm -= 2097152;
          const page = (((base + i * 4) & ~4095) + imm * 4096) >>> 0;
          target = (page + (sh ? imm12 << 12 : imm12)) >>> 0;
        }
      }
      if (target === null || target <= 16777216) continue;
      let isBL = false;
      for (let k = i + 2; k <= Math.min(i + 4, words.length - 1); k++) {
        const wk = words[k];
        if (((wk & 0xFC000000) >>> 0) === 0x94000000 || ((wk & 0xFFFFFC1F) >>> 0) === 0xD63F0000) { isBL = true; break; } // BL or BLR
      }
      if (rd === 0 && isBL) return target;
      if (!fallback && rd === 0) fallback = target;
    }
    return fallback;
  }

  /* ---------------- ELF parser (libil2cpp.so) ---------------- */
  async function parseElf(file) {
    const headBuf = await file.slice(0, 4096).arrayBuffer();
    const hv = new DataView(headBuf);
    if (headBuf.byteLength < 16) throw new Error('File is too small to be an ELF binary');
    // ELF magic must be checked byte-wise: 7F 'E' 'L' 'F'.
    // (The original site reads it with getUint32(0) in big-endian,
    //  i.e. 0x7F454C46; reading it little-endian — 0x464C457F —
    //  can never match and rejected every valid .so file.)
    if (!(hv.getUint8(0) === 0x7F && hv.getUint8(1) === 0x45 && hv.getUint8(2) === 0x4C && hv.getUint8(3) === 0x46)) {
      throw new Error('Invalid ELF magic in libil2cpp.so');
    }
    const is64 = hv.getUint8(4) === 2;
    const le = hv.getUint8(5) === 1;
    const segments = [];
    let phoff = 0, phentsize = 0, phnum = 0;
    if (is64) {
      phoff = Number(hv.getBigUint64(32, le));
      phentsize = hv.getUint16(54, le);
      phnum = hv.getUint16(56, le);
    } else {
      phoff = hv.getUint32(28, le);
      phentsize = hv.getUint16(42, le);
      phnum = hv.getUint16(44, le);
    }
    if (!phentsize) phentsize = is64 ? 56 : 32;
    // Extended program-header count (PN_XNUM): real count is in
    // section header 0's sh_size when e_phnum == 0xFFFF.
    if (phnum === 0xFFFF) {
      try {
        if (is64) {
          const shoff0 = Number(hv.getBigUint64(40, le));
          const shentsize0 = hv.getUint16(58, le) || 64;
          if (shoff0 > 0) {
            const b0 = await file.slice(shoff0 + 32, shoff0 + 40).arrayBuffer();
            phnum = Number(new DataView(b0).getBigUint64(0, le));
          }
        } else {
          const shoff0 = hv.getUint32(32, le);
          if (shoff0 > 0) {
            const b0 = await file.slice(shoff0 + 20, shoff0 + 24).arrayBuffer();
            phnum = new DataView(b0).getUint32(0, le);
          }
        }
      } catch (e) { /* keep 0xFFFF; loop below is bounds-guarded */ }
    }
    if (phoff < 0 || phoff >= file.size) throw new Error('Invalid ELF program header offset in libil2cpp.so');
    let phBuf = headBuf, phView = hv;
    if (phoff + phnum * phentsize > 4096) {
      phBuf = await file.slice(phoff, phoff + phnum * phentsize).arrayBuffer();
      phView = new DataView(phBuf);
      phoff = 0;
    }
    for (let i = 0; i < phnum; i++) {
      const o = phoff + i * phentsize;
      if (o + 4 > phView.byteLength) break;
      if (phView.getUint32(o, le) === 1 && o + (is64 ? 40 : 20) <= phView.byteLength) { // PT_LOAD
        let off, vaddr, filesz, pflags = 5;
        if (is64) {
          off = Number(phView.getBigUint64(o + 8, le));
          vaddr = Number(phView.getBigUint64(o + 16, le));
          filesz = Number(phView.getBigUint64(o + 32, le));
          if (o + 8 <= phView.byteLength) pflags = phView.getUint32(o + 4, le);
        } else {
          off = phView.getUint32(o + 4, le);
          vaddr = phView.getUint32(o + 8, le);
          filesz = phView.getUint32(o + 16, le);
          if (o + 28 <= phView.byteLength) pflags = phView.getUint32(o + 24, le);
        }
        segments.push({ offset: off, vaddr, filesz, flags: pflags });
      }
    }
    // .rela.dyn (64-bit only)
    let relaDyn = null;
    if (is64 && file.size > 64) {
      try {
        const shoff = Number(hv.getBigUint64(40, le));
        const shentsize = hv.getUint16(58, le);
        const shnum = hv.getUint16(60, le);
        const shstrndx = hv.getUint16(62, le);
        if (shoff > 0 && shentsize > 0 && shnum > 0) {
          const shBuf = await file.slice(shoff, shoff + shnum * shentsize).arrayBuffer();
          const shView = new DataView(shBuf);
          const strTabOff = Number(shView.getBigUint64(shstrndx * shentsize + 24, le));
          const strTabSize = Number(shView.getBigUint64(shstrndx * shentsize + 32, le));
          const strBuf = await file.slice(strTabOff, strTabOff + strTabSize).arrayBuffer();
          const strBytes = new Uint8Array(strBuf);
          for (let i = 0; i < shnum; i++) {
            const o = i * shentsize;
            const nameOff = shView.getUint32(o, le);
            const shOffset = Number(shView.getBigUint64(o + 24, le));
            const shSize = Number(shView.getBigUint64(o + 32, le));
            const shEnt = Number(shView.getBigUint64(o + 56, le)) || 24;
            let name = '';
            for (let j = nameOff; j < strBytes.length && strBytes[j] !== 0; j++) name += String.fromCharCode(strBytes[j]);
            if (name === '.rela.dyn') {
              relaDyn = { offset: shOffset, count: Math.floor(shSize / shEnt), entSize: shEnt };
              break;
            }
          }
        }
      } catch (e) { console.warn('ELF rela parsing error:', e); }
    }
    return {
      is64, segments, relaDyn, file,
      vaddrToFileOffset(vaddr) {
        if (file && file.size && vaddr < file.size &&
            (file.name.includes('start address') || segments.length <= 1 ||
             (segments[0] && segments[0].offset === 0 && segments[0].vaddr === 0))) return vaddr;
        for (const s of segments) {
          if (vaddr >= s.vaddr && vaddr < s.vaddr + s.filesz) return s.offset + (vaddr - s.vaddr);
        }
        return vaddr;
      },
      async findRelocTarget(target) {
        if (!is64 || !relaDyn) return null;
        let lo = 0, hi = relaDyn.count - 1;
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          const buf = await file.slice(relaDyn.offset + mid * relaDyn.entSize, relaDyn.offset + (mid + 1) * relaDyn.entSize).arrayBuffer();
          const dv = new DataView(buf);
          const off = Number(dv.getBigUint64(0, true));
          if (off === target) return Number(dv.getBigInt64(16, true));
          if (off < target) lo = mid + 1; else hi = mid - 1;
        }
        return null;
      },
      async readRawWords(offset, count) {
        count = count || 16;
        const buf = await file.slice(offset, offset + count * 4).arrayBuffer();
        const dv = new DataView(buf);
        const out = [];
        for (let i = 0; i < count; i++) out.push(dv.getUint32(i * 4, true));
        return out;
      },
      async readBytes(offset, len) {
        len = len || 16;
        const buf = await file.slice(offset, offset + len).arrayBuffer();
        return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
      }
    };
  }

  /* ---------------- dump.cs catalogue resolution (local) ---------------- */
  const BONE_MAP = [
    ['RightHand', 'Right hand bone / RightWristJoint'],
    ['Head', 'Head bone node (Standard Aimbot target)'],
    ['Hip', 'Hips root transform node'],
    ['Spine', 'Main spine node / Chest junction'],
    ['Root', 'Character base root node'],
    ['Groin', 'Groin / Lower Pelvis node'],
    ['PelvisJoint', 'Pelvis joint bone node'],
    ['RootBone', 'SkinnedMeshRenderer rootBone anchor'],
    ['LeftAnkle', 'Left ankle bone (Alias: LeftCalf)'],
    ['RightAnkle', 'Right ankle bone (Alias: RightCalf)'],
    ['ToeLeft', 'Left toe bone (Alias: LeftFoot)'],
    ['ToeRight', 'Right toe bone (Alias: RightFoot)'],
    ['LeftHand', 'Left hand bone node'],
    ['Transform', 'Player GameObject Transform'],
    ['LeftShoulder', 'Left shoulder transform node'],
    ['RightShoulder', 'Right shoulder transform node'],
    ['RightWrist', 'Right wrist transform node'],
    ['LeftWrist', 'Left wrist transform node'],
    ['RightElbow', 'Right elbow transform node'],
    ['LeftElbow', 'Left elbow transform node'],
    ['HeadCollider', 'Head sphere/capsule collider (Aimbot visible check)']
  ];

  const PROFILE_MAP = {
    AccountID: ['ulong', 'Player account ID'],
    Region: ['string', 'Player region string'],
    Level: ['uint', 'Player account level'],
    NickName: ['string', 'Player profile nickname'],
    ClanName: ['string', 'Player guild/clan name'],
    ClanID: ['ulong', 'Player guild/clan ID'],
    Rank: ['int', 'BR Rank tier'],
    RankPoint: ['int', 'BR Rank points'],
    CSRank: ['int', 'CS Rank tier'],
    CSRankPoint: ['int', 'CS Rank points'],
    GroupMemberCnt: ['uint', 'Group member count'],
    GroupMode: ['uint', 'Group mode'],
    GroupId: ['ulong', 'Group ID'],
    MatchMode: ['uint', 'Match mode'],
    GameMode: ['uint', 'Game mode'],
    MapID: ['uint', 'Map ID'],
    RoomID: ['ulong', 'Custom room ID'],
    RoomType: ['uint', 'Custom room type'],
    RoomMember: ['uint', 'Custom room member count'],
    RoomMaxMember: ['uint', 'Custom room max members']
  };

  // Engine-bone clusters in Player: contiguous ITransformNode runs beyond
  // the first (positional-window) cluster. The cluster size identifies the
  // semantic label layout (verified stable across OB54/OB55/OB56 dumps);
  // field names/offsets always come from the loaded dump.
  const ENGINE_CLUSTER_LABELS = {
    7: [
      ['SpineBoneTF', 'Player.get_SpineBoneTransform()'],
      ['ShoulderBoneTF', 'Player.get_ShoulderBoneTransform()'],
      ['RightLegBoneTF', 'Player.get_RightLegBoneTransform()'],
      ['HeadBoneTF', 'Player.get_HeadBoneTransform()'],
      ['HipsBoneTF', 'Player.get_HipsBoneTransform()'],
      null,
      ['BoneLeftWeapon', 'Player.get_BoneLeftWeapon()']
    ],
    9: [
      ['LegBoneLeft', 'Player.get_LegBoneLeft() dedicated left leg'],
      ['LegBoneRight', 'Player.get_LegBoneRight() dedicated right leg'],
      ['ArmBoneLeft', 'Player.get_ArmBoneLeft() dedicated left arm'],
      ['ArmBoneRight', 'Player.get_ArmBoneRight() dedicated right arm'],
      ['FootBoneLeft', 'Player.get_FootBoneLeft() dedicated left foot'],
      ['FootBoneRight', 'Player.get_FootBoneRight() dedicated right foot'],
      ['HandBoneLeft', 'Player.get_HandBoneLeft() dedicated left hand'],
      ['HandBoneRight', 'Player.get_HandBoneRight() dedicated right hand'],
      ['NeckBone', 'Player.get_NeckBone() dedicated character neck bone']
    ]
  };

  const PATCH_CATALOGUE = [
    { clsSub: 'PlayerAttributes', method: 'GetScatterRate', match: 'exact', name: 'No Recoil', category: 'Weapon', desc: 'Zero Bullet Spread / No Scatter', rvaOnly: true },
    { clsSub: 'PlayerAttributes', method: 'get_IsAmmoFree', match: 'exact', name: 'Unlimited Ammo', category: 'Weapon', desc: 'Infinite Free Ammo Without Consumption', rvaOnly: true },
    { clsSub: 'PlayerAttributes', method: 'GetWeaponRunSpeedScale', match: 'exact', name: 'Speed Hack', category: 'Movement', desc: 'Fast Run Speed With Weapon Equipped', rvaOnly: true },
    { clsSub: 'PlayerAttributes', method: 'get_FSModeUseMedikitFasterRate', match: 'exact', name: 'Fast Medkit', category: 'Player', desc: 'Instant Medkit Usage (Max Speed Rate)', rvaOnly: true },
    { clsSub: 'UGCAttachmentRepItem', method: 'get_FastAutoReloadSpeed', match: 'exact', name: 'Fast Reload', category: 'Weapon', desc: 'Instant Fast Auto Reload Speed', rvaOnly: true },
    { clsSub: 'UIHudPreparationTimerController', method: 'OnPreparationCancel', match: 'exact', name: 'Fast Spawn', category: 'Gameplay', desc: 'Skip Preparation Timer / Instant Spawn', rvaOnly: true },
    { clsSub: 'Player', method: 'get_InSwapWeaponCD', match: 'exact', name: 'Fast Switch All Guns', category: 'Weapon', desc: 'No Weapon Switch Delay / Instant Swap', rvaOnly: false },
    { clsSub: 'Player', method: 'OnStartChangeWeapon', match: 'exact', name: 'Fast Weapon Switch', category: 'Weapon', desc: 'Instant Weapon Switch (Bypass Delay)', rvaOnly: false },
    { clsSub: 'Player', method: 'IsFreeMove', match: 'exact', name: 'Free FOV', category: 'Movement', desc: 'Free FOV / Camera Look', rvaOnly: false },
    { clsSub: 'Player', method: 'get_IsGod', match: 'exact', name: 'Gold Body', category: 'Player', desc: 'God Mode / Invulnerability', rvaOnly: false },
    { clsSub: 'Player', method: 'UseHighQualityAvatar', match: 'exact', name: 'HD Map', category: 'Display', desc: 'Force Ultra High Quality Avatar / HD Render', rvaOnly: false },
    { clsSub: '', method: 'ResetGuest', match: 'contains', name: 'Guest Reset', category: 'Profile', desc: 'Reset Guest Session / Bypass Guest Lock', rvaOnly: false },
    { clsSub: 'UIModelUser', method: 'get_UserCoins', match: 'exact', name: 'Money Hack', category: 'Profile', desc: 'Client Coins Display Bypass', rvaOnly: true },
    { clsSub: 'UIModelUser', method: 'get_UserGems', match: 'exact', name: 'Unlimited Diamonds', category: 'Profile', desc: 'Client Gems / Diamonds Display Bypass', rvaOnly: true },
    { clsSub: 'Camera', method: 'WorldToScreenPoint', match: 'exact', name: 'WorldToScreen', category: 'Camera', desc: 'Unity Camera.WorldToScreenPoint RVA', rvaOnly: true },
    { clsSub: 'GameFacade', method: 'IsEmulator', match: 'exact', name: 'Bypass IsEmulator', category: 'Anti-Detect', desc: 'Returns false — Hides emulator detection', rvaOnly: false },
    { clsSub: 'GameFacade', method: 'LogReportCheat', match: 'contains', name: 'Block Cheat Report Log', category: 'Anti-Detect', desc: 'Suppresses cheat report telemetry sent to backend', rvaOnly: false },
    { clsSub: 'EventLogger', method: 'LogReportCheatInHistory', match: 'exact', name: 'Block Cheat History Log', category: 'Anti-Detect', desc: 'Suppresses cheat history event telemetry to server', rvaOnly: false },
    { clsSub: 'GameSettingData', method: 'IsHighFPS120Open', match: 'exact', name: '120 Fps', category: 'Display', desc: 'Unlock 120 FPS Display Mode', rvaOnly: false },
    { clsSub: 'GameSettingData', method: 'IsHighFPS144Open', match: 'exact', name: '144 Fps', category: 'Display', desc: 'Unlock 144 FPS Display Mode', rvaOnly: false },
    { clsSub: 'GameFacade', method: 'IsPlayerReadyNeedDelay', match: 'exact', name: 'NO Delay Run', category: 'Gameplay', desc: 'Instant Ready — No Delay On Run Start', rvaOnly: true },
    { clsSub: 'GameFacade', method: 'IsUnlimitedGloowall', match: 'exact', name: 'Unlimited Gloowall', category: 'Gameplay', desc: 'Infinite GlooWall — Never Run Out', rvaOnly: true },
    { clsSub: 'GameFacade', method: 'IsUnlimitedThrowables', match: 'exact', name: 'Unlimited Grenades', category: 'Gameplay', desc: 'Unlimited Grenades & Throwables', rvaOnly: true },
    { clsSub: 'GameFacade', method: 'NeedffantihackEmulatorCheck', match: 'exact', name: 'Bypass EMU Antihack', category: 'Anti-Detect', desc: 'Skips emulator antihack check call', rvaOnly: false },
    { clsSub: 'UIModelRole', method: 'CheckIsBadge', match: 'exact', sigSub: 'BadgeInfoInGame', name: 'VBadge', category: 'Profile', desc: 'Verified Badge / V-Badge Unlock', rvaOnly: false },
    { clsSub: 'UIFrontEndScene', method: '<ShowEmulatorErrorWnd>b__', match: 'contains', name: 'Block EMU Error Wnd', category: 'Anti-Detect', desc: 'Suppresses emulator error window from showing', rvaOnly: false },
    { clsSub: 'MobileReplayManager', method: 'GetReplayIsEmulatorPool', match: 'exact', name: 'Bypass EMU Replay Pool', category: 'Anti-Detect', desc: 'Returns false — Hides emulator pool flag in replay', rvaOnly: false },
    { clsSub: 'UIModelMatch', method: 'GetUserPlatform', match: 'exact', name: 'Force Mobile Platform', category: 'Anti-Detect', desc: 'Returns 1 — Forces mobile platform ID (hides emulator)', rvaOnly: false },
    { clsSub: 'UIModelGroup', method: 'CheckEmulatorWarningEnable', match: 'contains', name: 'Bypass EMU Warning', category: 'Anti-Detect', desc: 'Disables emulator warning popup enable check', rvaOnly: false },
    { clsSub: 'UIHudReplayMatchIDController', method: 'SetEmulatorIcon', match: 'exact', name: 'Hide EMU Icon', category: 'Anti-Detect', desc: 'Prevents emulator icon from being shown in HUD', rvaOnly: false },
    { clsSub: 'UIHudUserIDController', method: 'OnRefreshVisibility', match: 'exact', name: 'Block UserID Visibility', category: 'Anti-Detect', desc: 'Suppresses user ID visibility refresh — hides emulator badge', rvaOnly: false }
  ];
  function patchBytes(name, is64) {
    const T = {
      'Guest Reset': ['20 00 80 52 C0 03 5F D6', '01 00 A0 E3 1E FF 2F E1'],
      'Free FOV': ['20 00 80 52 C0 03 5F D6', '01 00 A0 E3 1E FF 2F E1'],
      'Gold Body': ['20 00 80 52 C0 03 5F D6', '01 00 A0 E3 1E FF 2F E1'],
      'HD Map': ['20 00 80 52 C0 03 5F D6', '01 00 A0 E3 1E FF 2F E1'],
      'Fast Switch All Guns': ['00 00 80 52 C0 03 5F D6', '00 00 A0 E3 1E FF 2F E1'],
      'Bypass IsEmulator': ['00 00 80 52 C0 03 5F D6', '00 00 A0 E3 1E FF 2F E1'],
      'Fast Weapon Switch': ['C0 03 5F D6', '1E FF 2F E1'],
      'Block Cheat Report Log': ['C0 03 5F D6 1F 20 03 D5', '1E FF 2F E1 1F 20 03 D5'],
      'Block Cheat History Log': ['C0 03 5F D6 1F 20 03 D5', '1E FF 2F E1 1F 20 03 D5'],
      '120 Fps': ['20 00 80 52 C0 03 5F D6', '01 00 A0 E3 1E FF 2F E1'],
      '144 Fps': ['20 00 80 52 C0 03 5F D6', '01 00 A0 E3 1E FF 2F E1'],
      'VBadge': ['20 00 80 52 C0 03 5F D6', '01 00 A0 E3 1E FF 2F E1'],
      'Force Mobile Platform': ['20 00 80 52 C0 03 5F D6', '01 00 A0 E3 1E FF 2F E1'],
      'Bypass EMU Antihack': ['00 00 80 52 C0 03 5F D6', '00 00 A0 E3 1E FF 2F E1'],
      'Bypass EMU Replay Pool': ['00 00 80 52 C0 03 5F D6', '00 00 A0 E3 1E FF 2F E1'],
      'Bypass EMU Warning': ['00 00 80 52 C0 03 5F D6', '00 00 A0 E3 1E FF 2F E1'],
      'Block EMU Error Wnd': ['C0 03 5F D6 1F 20 03 D5', '1E FF 2F E1 1F 20 03 D5'],
      'Block UserID Visibility': ['C0 03 5F D6 1F 20 03 D5', '1E FF 2F E1 1F 20 03 D5'],
      'Hide EMU Icon': ['C0 03 5F D6 1F 20 03 D5', '1E FF 2F E1 1F 20 03 D5']
    };
    const b = T[name];
    if (!b) return { replaceAob: null, altReplaceAob: null };
    return { replaceAob: is64 ? b[0] : b[1], altReplaceAob: (name === 'Guest Reset' && is64) ? '20 00 80 D2 C0 03 5F D6' : null };
  }

  function resolveLocal(is64Bit, playerFields, candidateFields, candidateMethods, structInfo) {
    const detectedArch = is64Bit ? 'ARM64 (64-Bit / v8a)' : 'ARMv7 (32-Bit / v7a)';
    const ptrType = is64Bit ? 'uint64_t' : 'uint32_t';
    const coreOffsets = [
      { category: 'Engine', name: 'StaticClass', offsetHex: is64Bit ? '0xB8' : '0x5C', offsetDec: is64Bit ? 184 : 92, type: ptrType, fieldOrMethod: 'Il2CppClass->static_fields', className: 'Engine', desc: 'Il2CppClass static_fields offset' },
      { category: 'Engine', name: 'TransformToHierarchy', offsetHex: is64Bit ? '0x38' : '0x20', offsetDec: is64Bit ? 56 : 32, type: ptrType, fieldOrMethod: 'TransformHierarchy', className: 'Engine', desc: 'Unity Transform -> TransformHierarchy' },
      { category: 'Engine', name: 'TransformToIndex', offsetHex: '0x40', offsetDec: 64, type: 'int32_t', fieldOrMethod: 'HierarchyIndex', className: 'Engine', desc: 'Unity Transform -> Hierarchy Index' }
    ];
    if (!is64Bit) coreOffsets[2].offsetHex = '0x24';
    if (!is64Bit) coreOffsets[2].offsetDec = 36;

    // Shared structural helpers. Type-name handling must survive dumps
    // whose type references are unreliable (e.g. a 64-bit dump produced
    // with a mismatched metadata table, where every class-typed field
    // shows a wrong but consistent type string): primitives stay intact,
    // and equality/shape/position patterns remain valid. All rules below
    // therefore prefer semantic/structural anchors and only fall back to
    // literal type names where they help on clean dumps.
    const PRIM_BASE = new Set(['string', 'int', 'uint', 'bool', 'float', 'double', 'byte', 'short', 'long', 'char', 'sbyte', 'ushort', 'object', 'void']);
    function isPrimType(t) { if (!t) return true; return PRIM_BASE.has(String(t).replace(/\[\]+$/, '')); }
    // Consecutive same-type runs (non-primitive, non-generic, instance
    // offsets only - the static-field run starting at 0x0 is excluded).
    function computeRuns(fields) {
      const runs = []; let i = 0;
      while (i < fields.length) {
        let j = i;
        while (j + 1 < fields.length && fields[j + 1][1] === fields[i][1]) j++;
        if (!isPrimType(fields[i][1]) && !String(fields[i][1]).includes('<') && hexToDec(fields[i][2]) > 0) runs.push({ len: j - i + 1, idx: i, type: fields[i][1] });
        i = j + 1;
      }
      return runs;
    }
    // Bone-node type = type of the longest such run; window start = first
    // run of that type with length >= 6. Verified on OB54/OB55/OB56 and on
    // the type-scrambled OB55-V8A dump.
    function windowStartOf(fields) {
      const runs = computeRuns(fields);
      let longest = null;
      for (const r of runs) if (!longest || r.len > longest.len) longest = r;
      if (!longest) return { idx: -1, nodeType: null };
      for (const r of runs) if (r.type === longest.type && r.len >= 6) return { idx: r.idx, nodeType: longest.type };
      return { idx: -1, nodeType: longest.type };
    }

    // Bones: 21-field window starting at the bone-node run (unfiltered -
    // types echo as-is, so Transform may appear mid-window and
    // HeadCollider is a Collider).
    let bones = [];
    let boneFields = null;
    const pf = playerFields || [];
    const pfWin = windowStartOf(pf);
    const nodeType = pfWin.nodeType;
    if (pfWin.idx >= 0) {
      const win = pf.slice(pfWin.idx, pfWin.idx + 21);
      if (win.length >= 21) boneFields = win;
    }
    if (!boneFields) {
      const itnIdx = pf.findIndex(f => f[1] === 'ITransformNode');
      if (itnIdx >= 0) {
        const win = pf.slice(itnIdx, itnIdx + 21);
        if (win.length >= 21) boneFields = win;
      }
    }
    if (boneFields && boneFields.length) {
      bones = BONE_MAP.slice(0, boneFields.length).map((pair, i) => {
        const f = boneFields[i];
        return { category: 'Bones', name: pair[0], offsetHex: f[2], offsetDec: hexToDec(f[2]), type: f[1], fieldOrMethod: f[0], className: 'Player', desc: pair[1] };
      });
      if (boneFields[1]) bones.push({ category: 'Bones', name: 'Neck (Head Alias)', offsetHex: boneFields[1][2], offsetDec: hexToDec(boneFields[1][2]), type: boneFields[1][1], fieldOrMethod: boneFields[1][0], className: 'Player', desc: 'Standard ESP/Aimbot Neck mapped to Head node' });
      if (boneFields[3]) bones.push({ category: 'Bones', name: 'Neck (Spine Alias)', offsetHex: boneFields[3][2], offsetDec: hexToDec(boneFields[3][2]), type: boneFields[3][1], fieldOrMethod: boneFields[3][0], className: 'Player', desc: 'Alternative ESP/Aimbot Neck mapped to Upper Spine node' });
      bones.sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
    }
    // Engine bones: further contiguous ITransformNode clusters in Player
    // beyond the first cluster (which feeds the positional window above).
    // Clusters are runs of ITransformNode-typed fields whose offsets are
    // dense (gap <= 0x20); cluster size identifies the label layout.
    // Works on any build (OB54/OB55/OB56 verified) with no fixed names.
    const extraBones = [];
    const itnFields = pf.filter(f => f[1] === (nodeType || 'ITransformNode'));
    const boneClusters = [];
    for (const f of itnFields) {
      const off = hexToDec(f[2]);
      const last = boneClusters[boneClusters.length - 1];
      if (!last || off - last.prevOff > 0x20) boneClusters.push({ prevOff: off, items: [f] });
      else { last.items.push(f); last.prevOff = off; }
    }
    for (let ci = 1; ci < boneClusters.length; ci++) {
      const items = boneClusters[ci].items;
      const labels = ENGINE_CLUSTER_LABELS[items.length];
      if (!labels) continue;
      items.forEach((f, idx) => {
        const L = labels[idx];
        if (!L) return;
        const nm = L[0] + ' (Engine)';
        if (bones.some(b => b.name === nm)) return;
        extraBones.push({ category: 'Bones', name: nm, offsetHex: f[2], offsetDec: hexToDec(f[2]), type: f[1], fieldOrMethod: f[0], className: 'Player', desc: L[1] });
      });
    }
    extraBones.sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
    bones = bones.concat(extraBones);

    // Core offsets from candidate fields
    const seen = new Set(coreOffsets.map(c => c.name));
    function pushCore(e) { if (!seen.has(e.name)) { seen.add(e.name); coreOffsets.push(e); } }
    function mk(category, name, offHex, type, fom, cls, desc) {
      return { category, name, offsetHex: offHex, offsetDec: hexToDec(offHex), type, fieldOrMethod: fom, className: cls, desc };
    }
    function pushProfilePair(offHex) {
      pushCore(mk('Profile', 'BaseProfileInfo', offHex, 'BaseProfileInfo', 'BaseProfileInfo', 'PlayerNetwork', 'PlayerNetwork BaseProfileInfo pointer'));
      pushCore(mk('Profile', 'BaseProfileInfo_Alt', offHex, 'BaseProfileInfo', 'BaseProfileInfo', 'PlayerNetwork', 'Alias for BaseProfileInfo'));
    }
    function normFieldName(n) {
      let s2 = String(n || ''), prev;
      do { prev = s2; s2 = s2.replace(/^(m_|_)/, ''); } while (s2 !== prev);
      return s2;
    }
    function clsHas(c2, sub) { return !!c2 && c2.includes(sub); }

    // ---------- Generic structural resolution ----------
    // Every rule below derives its target class/field from the loaded
    // dump's structure (inheritance chains, field types, adjacency and
    // ordinal patterns verified identical across OB54/OB55/OB56), never
    // from per-build obfuscated identifiers. Offsets are read from the
    // dump itself.
    const sInfo = structInfo || {};
    const classList = sInfo.classList || [];
    const classByName = sInfo.classByName || new Map();
    function C0(nm) { return nm ? (classByName.get(nm) || null) : null; }
    function flds(cls) { return cls ? cls.fields : []; }
    function isBacking(f) { return !!f && String(f[0]).endsWith('k__BackingField'); }

    const playerCls = C0('Player');
    const pFields = flds(playerCls); // [name, type, offHex] in dump order
    const boneWindowIdxStruct = windowStartOf(pFields).idx;

    // matchCls: type of MatchGame.m_Match (semantic anchors both sides).
    const matchGameCls = C0('MatchGame');
    let matchCls = null, matchClsName = null;
    for (const f of flds(matchGameCls)) {
      if (f[0] === 'm_Match') { matchClsName = f[1]; matchCls = C0(f[1]); break; }
    }
    if (!matchCls && sInfo.matchClass) { matchClsName = sInfo.matchClass; matchCls = C0(matchClsName); }

    // weaponCls: type of Player.ActiveUISightingWeapon (semantic anchor
    // string). The class itself is located by its distinctive head-field
    // shape [float, byte[], float, float, bool, float, int, bool, then 6
    // class-typed fields], unique in every dump and immune to type-name
    // scrambling; the anchor-name lookup is the fallback.
    let weaponClsName = sInfo.weaponClass || null;
    if (!weaponClsName) {
      for (const f of pFields) { if (f[0] === 'ActiveUISightingWeapon') { weaponClsName = f[1]; break; } }
    }
    const weaponAnchorName = weaponClsName;
    let weaponCls = C0(weaponClsName);
    let weaponPatIdx = -1;
    {
      const pat = ['float', 'byte[]', 'float', 'float', 'bool', 'float', 'int', 'bool'];
      outerPat:
      for (const c of classList) {
        const fs = c.fields;
        if (fs.length < 14) continue;
        for (let s = 0; s + 13 < fs.length; s++) {
          let ok = true;
          for (let k = 0; k < 8; k++) if (fs[s + k][1] !== pat[k]) { ok = false; break; }
          if (!ok) continue;
          for (let k = 8; k < 14; k++) if (isPrimType(fs[s + k][1])) { ok = false; break; }
          if (ok) { weaponCls = c; weaponPatIdx = s; break outerPat; }
        }
      }
    }

    // cgkjCls (sAim holder class): unique class whose head shape is
    // [<generic>, <class>, <class>, V, V, V, V, int, float] with V a
    // 12-byte-stride class type (the Vector3 slots). Immune to type-name
    // scrambling; the LevelCannon link below is only a fallback.
    function cgkjShapeOk(cls) {
      if (!cls) return false;
      const fs = cls.fields;
      return fs.length >= 21 && fs[2][1] === 'Collider' &&
        fs[3][1] === 'Vector3' && fs[4][1] === 'Vector3' &&
        fs[5][1] === 'Vector3' && fs[6][1] === 'Vector3' && fs[8][1] === 'float';
    }
    function cgkjFingerprint(cls) {
      if (!cls) return false;
      const fs = cls.fields;
      return fs.length >= 9 && String(fs[0][1]).includes('<') &&
        fs[3][1] === fs[4][1] && fs[4][1] === fs[5][1] && fs[5][1] === fs[6][1] &&
        !isPrimType(fs[3][1]) && !String(fs[3][1]).includes('<') &&
        fs[7][1] === 'int' && fs[8][1] === 'float' &&
        hexToDec(fs[4][2]) - hexToDec(fs[3][2]) === 12;
    }
    let cgkjCls = null, cgkjName = null, cgkjByFp = false;
    for (const c of classList) { if (cgkjFingerprint(c)) { cgkjCls = c; cgkjName = c.name; cgkjByFp = true; break; } }
    if (!cgkjCls) {
      const lcCls = C0('LevelCannon');
      if (lcCls && lcCls.fields[24] && cgkjShapeOk(C0(lcCls.fields[24][1]))) {
        cgkjName = lcCls.fields[24][1]; cgkjCls = C0(cgkjName);
      }
      if (!cgkjCls && lcCls) {
        for (const f of lcCls.fields) { const c = C0(f[1]); if (cgkjShapeOk(c)) { cgkjCls = c; cgkjName = f[1]; break; } }
      }
      if (!cgkjCls) {
        for (const c of classList) {
          if (cgkjShapeOk(c) && (c.bases || []).includes('ObjectPoolCallbackBase')) { cgkjCls = c; cgkjName = c.name; break; }
        }
      }
    }

    // ljigCls (WeaponData holder): unique class with exactly 2 fields whose
    // first field is typed as the weapon class, and which is itself used
    // as a weaponCls field type.
    let ljigName = null;
    if (weaponAnchorName) {
      const wtypes = new Set(flds(weaponCls).map(f => f[1]));
      for (const c of classList) {
        if (c.fields.length === 2 && c.fields[0][1] === weaponAnchorName && wtypes.has(c.name)) { ljigName = c.name; break; }
      }
      if (!ljigName) {
        for (const c of classList) {
          if (c.fields.length === 2 && c.fields[0][1] === weaponAnchorName) { ljigName = c.name; break; }
        }
      }
    }

    // ijhhCls: field immediately before the HippoCrisisWeaponData field in
    // the (unique) class that owns such a field.
    let ijhhCls = null, ijhhName = null;
    for (const c of classList) {
      const hi = c.fields.findIndex(f => f[1] === 'HippoCrisisWeaponData');
      if (hi > 0) { ijhhName = c.fields[hi - 1][1]; ijhhCls = C0(ijhhName); break; }
    }
    if (!ijhhCls) {
      // Fallback fingerprint: [string, string[], string, string, ...] with
      // a >=4-uint run immediately followed by an int run (unique).
      for (const c of classList) {
        const fs = c.fields;
        if (fs.length < 12 || fs[0][1] !== 'string' || fs[1][1] !== 'string[]' || fs[2][1] !== 'string' || fs[3][1] !== 'string') continue;
        let ok = false;
        for (let i = 4; i < fs.length; i++) {
          if (fs[i][1] !== 'uint') continue;
          let j = i;
          while (j < fs.length && fs[j][1] === 'uint') j++;
          if (j - i >= 4 && j < fs.length && fs[j][1] === 'int') { ok = true; break; }
          i = j - 1;
        }
        if (ok) { ijhhCls = c; ijhhName = c.name; break; }
      }
    }

    // iefjCls: ancestor of weaponCls (via first base chain) that owns an
    // ijhhCls-typed field (WeaponInfo).
    let iefjName = null, weaponInfoField = null;
    if (weaponCls && ijhhName) {
      const seenCls = new Set();
      let queue = (weaponCls.bases || []).slice();
      for (let depth = 0; depth < 3 && queue.length && !iefjName; depth++) {
        const next = [];
        for (const bn of queue) {
          if (seenCls.has(bn)) continue;
          seenCls.add(bn);
          const bc = C0(bn);
          if (!bc) continue;
          const hit = bc.fields.find(f => f[1] === ijhhName);
          if (hit) { iefjName = bn; weaponInfoField = hit; break; }
          for (const b2 of (bc.bases || [])) next.push(b2);
        }
        queue = next;
      }
    }
    if (!iefjName) {
      // Fallback fingerprint: the 6-field profile class
      // [uint, uint, string, int, <ijhh-typed>, int] (unique in all dumps);
      // WeaponInfo is its fields[4].
      for (const c of classList) {
        const fs = c.fields;
        if (fs.length === 6 && fs[0][1] === 'uint' && fs[1][1] === 'uint' && fs[2][1] === 'string' && fs[3][1] === 'int' && !isPrimType(fs[4][1]) && fs[5][1] === 'int') {
          iefjName = c.name; weaponInfoField = fs[4]; break;
        }
      }
    }

    // foflCls: CameraControllerBase field whose type is one of Player's
    // base classes (the observer-player reference).
    const ccCls = C0('CameraControllerBase');
    let foflName = null;
    if (ccCls && playerCls) {
      const pb = new Set(playerCls.bases || []);
      for (const f of ccCls.fields) { if (pb.has(f[1])) { foflName = f[1]; break; } }
    }

    // --- Player-class structural patterns ---
    if (pFields.length) {
      // IsFiring quartet: bool backing field whose two preceding fields
      // share one class type, followed by a class-typed field and another
      // bool. (Clean dumps show TBTAction / Player.* there; the equality
      // pattern is what survives type-name scrambling.) Unique.
      for (let i = 2; i + 2 < pFields.length; i++) {
        const f = pFields[i];
        if (f[1] === 'bool' && isBacking(f) && !isPrimType(pFields[i - 1][1]) &&
            pFields[i - 1][1] === pFields[i - 2][1] && !isPrimType(pFields[i + 1][1]) && pFields[i + 2][1] === 'bool') {
          pushCore(mk('Aim', 'IsFiring', f[2], 'bool', f[0], 'Player', 'Firing state boolean / sAim anchor'));
          pushCore(mk('Aim', 'IS_FIRING', f[2], 'bool', f[0], 'Player', 'Alias for IsFiring'));
          pushCore(mk('Aim', 'sAim1', f[2], 'bool', f[0], 'Player', 'Alias for IsFiring'));
          pushCore(mk('Aim', 'SilentAim', f[2], 'bool', f[0], 'Player', 'Alias for IsFiring'));
          break;
        }
      }
      // Player_ShadowBase (preferred source): field sitting after
      // [LazyDictionary<uint,WeaponSkinRightDesc>, bool backing, float
      // backing] and before [bool backing, List<Player.*>]. Unique.
      // The PlayerNetwork.m_ShadowState rule in the CF loop below remains
      // as fallback.
      for (let i = 3; i + 2 < pFields.length; i++) {
        const f = pFields[i];
        if (pFields[i - 3][1] === 'LazyDictionary<uint,WeaponSkinRightDesc>' &&
            pFields[i - 2][1] === 'bool' && isBacking(pFields[i - 2]) &&
            pFields[i - 1][1] === 'float' && isBacking(pFields[i - 1]) &&
            pFields[i + 1][1] === 'bool' && isBacking(pFields[i + 1]) &&
            String(pFields[i + 2][1]).startsWith('List<Player.')) {
          pushCore(mk('Player', 'Player_ShadowBase', f[2], 'ShadowBase', f[0], 'Player', 'Player shadow base component'));
          break;
        }
      }
      if (!seen.has('Player_ShadowBase')) {
        // Scramble-tolerant form of the same layout: [generic, bool,
        // float] immediately before a class-typed (non-generic) field.
        // Unique in Player across OB54/OB55/OB56/V8A.
        for (let i = 3; i < pFields.length; i++) {
          const f = pFields[i];
          if (String(pFields[i - 3][1]).includes('<') && pFields[i - 2][1] === 'bool' && pFields[i - 1][1] === 'float' &&
              !isPrimType(f[1]) && !String(f[1]).includes('<')) {
            pushCore(mk('Player', 'Player_ShadowBase', f[2], 'ShadowBase', f[0], 'Player', 'Player shadow base component'));
            break;
          }
        }
      }
      // sAim2: Player field two slots before the semantic
      // LastAimingInfoFromWeapon* bool (the field-name anchor survives
      // type-name scrambling); fallback: 3rd cgkjCls-typed field.
      {
        let done = false;
        for (let i = 0; i + 2 < pFields.length; i++) {
          if (String(pFields[i + 2][0]).startsWith('LastAimingInfoFromWeapon')) {
            const f = pFields[i];
            pushCore(mk('Aim', 'sAim2', f[2], cgkjName || f[1], f[0], 'Player', 'SilentAim target struct pointer'));
            done = true; break;
          }
        }
        if (!done && cgkjName) {
          let k = -1;
          for (const f of pFields) {
            if (f[1] === cgkjName) { k++; if (k === 2) { pushCore(mk('Aim', 'sAim2', f[2], cgkjName, f[0], 'Player', 'SilentAim target struct pointer')); break; } }
          }
        }
      }
      // FollowCamera: first FollowCamera-typed Player field (semantic
      // type); fallback: the field immediately before the bone window
      // (that slot holds FollowCamera in every build).
      const fcF = pFields.find(f => f[1] === 'FollowCamera');
      if (fcF) pushCore(mk('Camera', 'FollowCamera', fcF[2], 'FollowCamera', fcF[0], 'Player', 'Player third-person follow camera controller'));
      else if (boneWindowIdxStruct > 0) {
        const bf = pFields[boneWindowIdxStruct - 1];
        if (bf) pushCore(mk('Camera', 'FollowCamera', bf[2], bf[1], bf[0], 'Player', 'Player third-person follow camera controller'));
      }
      // AvatarManager: first AvatarManager-typed Player field (semantic type).
      const amF = pFields.find(f => f[1] === 'AvatarManager');
      if (amF) pushCore(mk('Avatar', 'AvatarManager', amF[2], 'AvatarManager', 'AvatarManager', 'Player', 'Player dynamic avatar & skin manager'));
      // HeadCollider/AimbotVisible: first Collider field right after an
      // ITransformNode; fallback: bone-window slot 21. WeaponManager is
      // the field immediately after it. PlayerAttributes/AvatarManager
      // sit 6/7 slots after HeadCollider (all builds).
      let hcIdx = pFields.findIndex((f, i) => f[1] === 'Collider' && i > 0 && pFields[i - 1][1] === 'ITransformNode');
      if (hcIdx < 0) hcIdx = pFields.findIndex(f => f[1] === 'Collider');
      if (hcIdx < 0 && boneWindowIdxStruct >= 0) hcIdx = boneWindowIdxStruct + 20;
      if (hcIdx >= 0) {
        const hf = pFields[hcIdx];
        pushCore(mk('Collider', 'HeadCollider', hf[2], 'Collider', hf[0], 'Player', 'Head collider for aimbot visible check'));
        pushCore(mk('Collider', 'AimbotVisible', hf[2], 'Collider', hf[0], 'Player', is64Bit ? 'Alias for HeadCollider (64-bit: 0x738)' : 'Alias for HeadCollider (32-bit: 0x4E8)'));
        const wm = pFields[hcIdx + 1];
        if (wm) pushCore(mk('Weapon', 'WeaponManager', wm[2], wm[1], wm[0], 'Player', 'Player weapon inventory & manager'));
        const paS = pFields[hcIdx + 6], amS = pFields[hcIdx + 7];
        if (paS) {
          pushCore(mk('Player', 'PlayerAttributes', paS[2], 'PlayerAttributes', 'PlayerAttributes', 'Player', 'Health, reload speed, attributes'));
          pushCore(mk('Player', 'LocalPlayerAttributes', paS[2], 'PlayerAttributes', 'PlayerAttributes', 'Player', 'Alias for PlayerAttributes'));
        }
        if (amS) pushCore(mk('Avatar', 'AvatarManager', amS[2], 'AvatarManager', 'AvatarManager', 'Player', 'Player dynamic avatar & skin manager'));
      }
    }

    // --- AttackableEntity: fields[0] bool = IsDead, fields[1] Collider ---
    const atkCls = C0('AttackableEntity');
    if (atkCls && atkCls.fields.length >= 2) {
      const f0 = atkCls.fields[0], f1 = atkCls.fields[1];
      if (f0[1] === 'bool') pushCore(mk('Player', 'Player_IsDead', f0[2], 'bool', 'IsDead', 'AttackableEntity', 'Player dead / knocked state flag'));
      pushCore(mk('Collider', 'ReplaceCollider', f1[2], 'Collider', 'ColliderBackingField', 'AttackableEntity', 'AttackableEntity collider replacement'));
      pushCore(mk('Collider', 'SRDIVINE', f1[2], 'Collider', 'ColliderBackingField', 'AttackableEntity', 'Alias for ReplaceCollider'));
    }

    // --- Match class: LocalPlayer + MatchStatus trio ---
    // The match class (m_Match type) is also located structurally by the
    // unique [generic, string, uint, int, uint] run; on clean dumps it is
    // the same class, and it survives type-name scrambling.
    let trioCls = null, trioIntIdx = -1;
    for (const c of classList) {
      const fs2 = c.fields;
      for (let i = 0; i + 4 < fs2.length; i++) {
        if (String(fs2[i][1]).includes('<') && fs2[i + 1][1] === 'string' && fs2[i + 2][1] === 'uint' && fs2[i + 3][1] === 'int' && fs2[i + 4][1] === 'uint') { trioCls = c; trioIntIdx = i + 3; break; }
      }
      if (trioCls) break;
    }
    const mcCls = trioCls || matchCls;
    if (mcCls) {
      const fs = mcCls.fields;
      let li = fs.findIndex((f, i) => f[1] === 'Player' && i > 0 && fs[i - 1][1] === 'GameObject');
      if (li < 0) li = fs.findIndex(f => f[1] === 'Player');
      if (li < 0 && fs[30]) li = 30;
      if (li >= 0) pushCore(mk('Player', 'LocalPlayer', fs[li][2], 'Player', 'LocalPlayer', 'MatchGame', 'Local player instance pointer'));
      // MatchStatus: the int of the [generic, string, uint, int, uint] run.
      let msIdx = (mcCls === trioCls) ? trioIntIdx : -1;
      if (msIdx < 0) {
        for (let i = 3; i + 1 < fs.length; i++) {
          const f = fs[i];
          if (f[1] === 'int' && fs[i - 1][1] === 'uint' && fs[i - 2][1] === 'string' &&
              String(fs[i - 3][1]).includes('<') && fs[i + 1][1] === 'uint') { msIdx = i; break; }
        }
      }
      if (msIdx >= 0) {
        const f = fs[msIdx];
        pushCore(mk('Match', 'MatchStatus', f[2], 'int', f[0], 'MatchGame', 'Match status & state flag (0xAC / 0x8C)'));
        pushCore(mk('Match', 'MatchState', f[2], 'int', f[0], 'MatchGame', 'Alias for MatchStatus'));
        pushCore(mk('Match', 'MatchStatus_Dump', f[2], 'int', f[0], 'MatchGame', 'Alias for MatchStatus'));
      }
    }

    // --- cgkjCls fields: Vector3 ordinals + first float ---
    if (cgkjCls && cgkjName) {
      const fs = cgkjCls.fields;
      const vecs = cgkjByFp ? [fs[3], fs[4], fs[5], fs[6]] : fs.filter(f => f[1] === 'Vector3');
      if (vecs[0]) pushCore(mk('Aim', 'sAimHitPoint', vecs[0][2], 'Vector3', vecs[0][0], cgkjName, 'Silent aim hit point position'));
      if (vecs[1]) pushCore(mk('Aim', 'sAimNormal', vecs[1][2], 'Vector3', vecs[1][0], cgkjName, 'Silent aim hit normal vector'));
      if (vecs[2]) {
        pushCore(mk('Aim', 'sAim4', vecs[2][2], 'Vector3', vecs[2][0], cgkjName, 'Aim direction / trajectory vector (tiro: 0x40 / 0x2C)'));
        pushCore(mk('Aim', 'tiro', vecs[2][2], 'Vector3', vecs[2][0], cgkjName, 'Alias for sAim4'));
      }
      if (vecs[3]) {
        pushCore(mk('Aim', 'sAim3', vecs[3][2], 'Vector3', vecs[3][0], cgkjName, 'Firing origin / gun tip position (arma: 0x4C / 0x38)'));
        pushCore(mk('Aim', 'arma', vecs[3][2], 'Vector3', vecs[3][0], cgkjName, 'Alias for sAim3'));
      }
      const fl = cgkjByFp ? fs[8] : fs.find(f => f[1] === 'float');
      if (fl) pushCore(mk('Aim', 'sAimDistance', fl[2], 'float', fl[0], cgkjName, 'Aim target distance'));
    }

    // --- CameraControllerBase: Camera (fields[2]) + ObserverPlayer
    // (fields[3], the Player-typed slot right after Camera) ---
    if (ccCls) {
      const camF = ccCls.fields.find(f => f[1] === 'Camera') || ccCls.fields[2];
      if (camF) pushCore(mk('Camera', 'Camera', camF[2], 'Camera', 'Camera', 'CameraControllerBase', 'Main camera instance pointer'));
      const obsF = ccCls.fields[3];
      if (obsF) pushCore(mk('Camera', 'ObserverPlayer', obsF[2], 'Player', obsF[0], 'CameraControllerBase', 'Spectated / observed player instance'));
    }

    // --- Weapon class fields: WeaponData (ljig-typed) + WeaponGunFeel ---
    // Positional fallbacks relative to the weapon-class head pattern:
    // ljig-typed field is pattern+9, gun-feel field is pattern+27
    // (verified on OB54/OB55/OB56/V8A; gun-feel requires the profile
    // class to exist, which it does not on OB54).
    if (weaponCls) {
      if (ljigName) {
        const wf = weaponCls.fields.find(f => f[1] === ljigName);
        if (wf) pushCore(mk('Weapon', 'WeaponData', wf[2], 'WeaponData', 'WeaponData', 'Weapon', 'Weapon data profile pointer'));
      }
      if (!seen.has('WeaponData') && weaponPatIdx >= 0 && weaponCls.fields[weaponPatIdx + 9]) {
        const wf2 = weaponCls.fields[weaponPatIdx + 9];
        pushCore(mk('Weapon', 'WeaponData', wf2[2], 'WeaponData', 'WeaponData', 'Weapon', 'Weapon data profile pointer'));
      }
      const gf = weaponCls.fields.find(f => f[1] === 'WeaponGunFeelProfileData');
      if (gf) pushCore(mk('Weapon', 'WeaponGunFeel', gf[2], 'WeaponGunFeelProfileData', 'WeaponGunFeelProfileData', 'Weapon', 'Weapon recoil and gun feel profile'));
      if (!seen.has('WeaponGunFeel') && weaponPatIdx >= 0 && C0('WeaponGunFeelProfileData') && weaponCls.fields[weaponPatIdx + 27]) {
        const gf2 = weaponCls.fields[weaponPatIdx + 27];
        pushCore(mk('Weapon', 'WeaponGunFeel', gf2[2], 'WeaponGunFeelProfileData', 'WeaponGunFeelProfileData', 'Weapon', 'Weapon recoil and gun feel profile'));
      }
    }
    if (weaponInfoField && iefjName && ijhhName) {
      pushCore(mk('Weapon', 'WeaponInfo', weaponInfoField[2], ijhhName, weaponInfoField[0], iefjName, 'Weapon detailed info structure'));
    }

    // --- ijhhCls fields: WeaponName (fields[0] string) + WeaponID ---
    if (ijhhCls && ijhhName) {
      const fs = ijhhCls.fields;
      const wn = (fs[0] && fs[0][1] === 'string') ? fs[0] : fs.find(f => f[1] === 'string');
      if (wn) pushCore(mk('Weapon', 'WeaponName', wn[2], 'string', wn[0], ijhhName, 'Weapon display name string'));
      // WeaponID: second uint of the >=4-uint run immediately followed by
      // the int run (robust to OB54's different field[6]/[7] types).
      let wid = null;
      for (let i = 0; i < fs.length; i++) {
        if (fs[i][1] !== 'uint') continue;
        let j = i;
        while (j < fs.length && fs[j][1] === 'uint') j++;
        if (j - i >= 4 && j < fs.length && fs[j][1] === 'int') { wid = fs[i + 1]; break; }
        i = j - 1;
      }
      if (!wid && fs[9] && fs[9][1] === 'uint') wid = fs[9];
      if (wid) pushCore(mk('Weapon', 'WeaponID', wid[2], 'uint', wid[0], ijhhName, 'Weapon item definition ID'));
    }

    // --- AvatarManager class: IUmaAvatar-typed field ---
    const avmCls = C0('AvatarManager');
    if (avmCls) {
      const af = avmCls.fields.find(f => f[1] === 'IUmaAvatar') || avmCls.fields[48];
      if (af) pushCore(mk('Avatar', 'Avatar', af[2], 'IUmaAvatar', 'Avatar', 'AvatarManager', 'Player UMA avatar instance pointer'));
    }

    // --- Avatar_Data: UmaAvatarBase.umaData (semantic class + field) ---
    const uabCls = C0('UMAAvatarBase');
    if (uabCls) {
      const uf = uabCls.fields.find(f => f[0] === 'umaData');
      if (uf) pushCore(mk('Avatar', 'Avatar_Data', uf[2], 'UMAData', 'umaData', 'UmaAvatarBase', 'UMA avatar data structure pointer'));
    }

    // --- FireInterval: float two fields after GrenadeThrowSpeedScale ---
    const paCls = C0('PlayerAttributes');
    if (paCls) {
      const gi = paCls.fields.findIndex(f => f[0] === 'GrenadeThrowSpeedScale');
      if (gi >= 0 && paCls.fields[gi + 2] && paCls.fields[gi + 2][1] === 'float') {
        const ff = paCls.fields[gi + 2];
        pushCore(mk('Weapon', 'FireInterval', ff[2], 'float', ff[0], 'PlayerAttributes', 'Weapon firing interval delay'));
      }
    }

    // --- WeaponVisualRecoil: semantic field name anywhere (prefers the
    // WeaponGunFeelProfileData class when present) ---
    let vrCls = C0('WeaponGunFeelProfileData');
    let vrF = vrCls ? vrCls.fields.find(f => f[0] === 'enableVisualRecoil') : null;
    if (!vrF) {
      for (const c of classList) {
        const hit = c.fields.find(f => f[0] === 'enableVisualRecoil');
        if (hit) { vrCls = c; vrF = hit; break; }
      }
    }
    if (vrF && vrCls) pushCore(mk('Weapon', 'WeaponVisualRecoil', vrF[2], 'bool', 'enableVisualRecoil', vrCls.name, 'Visual weapon recoil enable toggle'));

    (candidateFields || []).forEach(cf => {
      const header = cf[0], line = cf[1], offHex = cf[2];
      const cls = cleanClassName(header);
      const toks = String(line).split('//')[0].trim().split(/[\s;]+/).filter(Boolean);
      if (toks.length < 2) return;
      const fieldName = toks[toks.length - 1];
      const typeTok = toks[toks.length - 2];
      const norm = normFieldName(fieldName);

      if (clsHas(cls, 'GameFacade') && norm === 'CurrentMatchGame') {
        pushCore(mk('Match', 'CurrentMatchGame', offHex, 'MatchGame', 'CurrentMatchGame', 'GameFacade', 'Active MatchGame pointer inside GameFacade static_fields'));
      }
      if (clsHas(cls, 'MatchGame') && fieldName === 'm_Match') {
        pushCore(mk('Match', 'CurrentMatch', offHex, 'Match', 'm_Match', 'MatchGame', 'Current match structure pointer'));
      }
      if (clsHas(cls, 'MatchGame') && fieldName === 'm_ReplicationEntitis') {
        pushCore(mk('Match', 'DictionaryEntities', offHex, 'Dictionary<ulong, Entity>', 'm_ReplicationEntitis', 'MatchGame', 'Active player & entity dictionary pool'));
      }
      if (clsHas(cls, 'ReplicationEntity') && fieldName === 'm_PRIDataPool') {
        pushCore(mk('Player', 'Player_Data', offHex, 'PRIDataPool', 'm_PRIDataPool', 'ReplicationEntity', 'Player replication data pool'));
      }
      if (clsHas(cls, 'PlayerNetwork') && fieldName === 'm_ShadowState') {
        pushCore(mk('Player', 'Player_ShadowBase', offHex, 'ShadowState', 'm_ShadowState', 'PlayerNetwork', 'PlayerNetwork shadow state component'));
      }
      if (clsHas(cls, 'PlayerNetwork') && typeTok === 'BaseProfileInfo') {
        pushProfilePair(offHex);
      }
      if (fieldName === 'umaData' && typeTok === 'UMAData') {
        pushCore(mk('Avatar', 'Avatar_Data', offHex, 'UMAData', 'umaData', 'UmaAvatar', 'UMA avatar data structure pointer'));
      }
      if (clsHas(cls, 'PlayerAttributes')) {
        const pamap = {
          BuffWeaponAmmoClip: ['int', 'Weapon ammo in clip buffer'],
          BuffWeaponReloadScale: ['float', 'Weapon reload scale multiplier'],
          FallingSpeedUpScale: ['float', 'Player falling speed multiplier'],
          GrenadeThrowSpeedScale: ['float', 'Grenade throwing speed scale'],
          RunSpeedUpScale: ['float', 'Player running speed multiplier']
        };
        if (pamap[norm]) pushCore(mk('Weapon', norm, offHex, pamap[norm][0], norm, 'PlayerAttributes', pamap[norm][1]));
        if (norm === 'ShootNoReload') {
          pushCore(mk('Weapon', 'ShootNoReload', offHex, 'bool', 'ShootNoReload', 'PlayerAttributes', 'No reload state boolean'));
          pushCore(mk('Weapon', 'NoReload', offHex, 'bool', 'ShootNoReload', 'PlayerAttributes', 'Alias for ShootNoReload'));
        }
      }
      if (clsHas(cls, 'UserControlHandler')) {
        if (norm === 'AxisData') pushCore(mk('Movement', 'UserControl_AxisData', offHex, 'UserControlAxisData[]', 'm_AxisData', 'UserControlHandler', 'Joystick / touch axis data array'));
        if (norm === 'FingerInDashArea') pushCore(mk('Movement', 'UserControl_FingerInDashArea', offHex, 'int', 'm_FingerInDashArea', 'UserControlHandler', 'Finger ID in dash area'));
        if (norm === 'LockFingerInDashArea') pushCore(mk('Movement', 'UserControl_LockFingerInDashArea', offHex, 'bool', 'm_LockFingerInDashArea', 'UserControlHandler', 'Lock finger in dash area flag'));
        if (fieldName === '<DashByMovingJoystick>k__BackingField') pushCore(mk('Movement', 'UserControl_DashByMovingJoystick', offHex, 'bool', '<DashByMovingJoystick>k__BackingField', 'UserControlHandler', 'Dash by moving joystick flag'));
      }
      if (clsHas(cls, 'UserControlAxisData')) {
        if (norm === 'Direction') pushCore(mk('Movement', 'AxisData_Direction', offHex, 'Vector3', 'Direction', 'UserControlAxisData', 'Joystick movement direction Vector3'));
        if (norm === 'IsTouched') pushCore(mk('Movement', 'AxisData_IsTouched', offHex, 'bool', 'm_IsTouched', 'UserControlAxisData', 'Joystick touched state boolean'));
      }
      // --- Header-signature gated rules (server requires "class X :" form) ---
      const hdrStr = String(header);
      if (/class\s+Player\s*:/.test(hdrStr)) {
        if (fieldName === 'OriginalNickName') {
          pushCore(mk('Player', 'Player_Name', offHex, 'string', 'OriginalNickName', 'Player', 'In-game nickname string pointer'));
        }
        if (fieldName === 'IsClientBot' || fieldName === 'bIsClientBot') {
          pushCore(mk('Extra', 'IsClientBot', offHex, 'bool', 'IsClientBot', 'Player', 'Bot detection flag'));
          pushCore(mk('Extra', 'Player_IsClientBot', offHex, 'bool', 'IsClientBot', 'Player', 'Alias for IsClientBot'));
        }
        if (fieldName === 'MainCameraTransform') {
          pushCore(mk('Camera', 'MainCameraTransform', offHex, 'Transform', 'MainCameraTransform', 'Player', 'Unity Main Camera Transform pointer'));
        }
        if (typeTok === 'PlayerAttributes') {
          pushCore(mk('Player', 'PlayerAttributes', offHex, 'PlayerAttributes', 'PlayerAttributes', 'Player', 'Health, reload speed, attributes'));
          pushCore(mk('Player', 'LocalPlayerAttributes', offHex, 'PlayerAttributes', 'PlayerAttributes', 'Player', 'Alias for PlayerAttributes'));
        }
        if (typeTok === 'UserControlHandler') {
          pushCore(mk('Movement', 'Player_UserControl', offHex, 'UserControlHandler', 'UserControlHandler', 'Player', 'Player touch/joystick UserControlHandler pointer'));
        }
        if (fieldName === 'ActiveUISightingWeapon') {
          pushCore(mk('Weapon', 'WeaponOnHand', offHex, typeTok, 'ActiveUISightingWeapon', 'Player', 'Currently held active sighting weapon'));
          pushCore(mk('Weapon', 'Weapon', offHex, typeTok, 'ActiveUISightingWeapon', 'Player', 'Alias for WeaponOnHand'));
        }
        if (fieldName === 'm_CurrentAimRotation') {
          pushCore(mk('Camera', 'AimRotation', offHex, 'Quaternion', 'm_CurrentAimRotation', 'Player', 'Player current aim rotation quaternion'));
        }
      }
      if (/class\s+UMAData\s*:/.test(hdrStr) && typeTok === 'bool') {
        if (fieldName === 'isTeammate') {
          pushCore(mk('Avatar', 'Avatar_Data_IsTeam', offHex, 'bool', 'isTeammate', 'UMAData', 'Teammate check boolean in UMAData'));
        }
        if (fieldName === 'isLocalPlayer') {
          pushCore(mk('Avatar', 'Avatar_Data_IsLocalPlayer', offHex, 'bool', 'isLocalPlayer', 'UMAData', 'Local player identity boolean in UMAData'));
        }
      }
      if (/class\s+Entity\s*:/.test(hdrStr) && fieldName === 'm_CachedTransform') {
        pushCore(mk('Player', 'Player_Transform', offHex, 'Transform', 'm_CachedTransform', 'Entity', 'Entity cached Unity Transform pointer'));
      }
      if (cls && cls.startsWith('BaseProfileInfo')) {
        const stripped = normFieldName(fieldName.replace(/^Profile_/, ''));
        if (PROFILE_MAP[stripped]) {
          const outName = stripped === 'GroupId' ? 'Profile_GroupID' : 'Profile_' + stripped;
          pushCore(mk('Profile', outName, offHex, PROFILE_MAP[stripped][0], stripped, 'BaseProfileInfo', PROFILE_MAP[stripped][1]));
        }
      }
    });

    // Patches from candidate methods (first match per feature wins)
    const patches = [];
    const seenPatch = new Set();
    (candidateMethods || []).forEach(cm => {
      const header = cm[0], line = String(cm[1]), rva = cm[2];
      const cls = cleanClassName(header);
      const idx = line.indexOf('(');
      if (idx < 0) return;
      const before = line.slice(0, idx).trim().split(/\s+/).filter(Boolean);
      const meth = before[before.length - 1];
      const hit = PATCH_CATALOGUE.find(p => ((!p.clsSub || String(header).includes(p.clsSub)) && (p.match === 'contains' ? meth.includes(p.method) : meth === p.method) && (!p.sigSub || line.includes(p.sigSub))));
      if (!hit || seenPatch.has(hit.name)) return;
      seenPatch.add(hit.name);
      const bytes = patchBytes(hit.name, is64Bit);
      patches.push({
        category: hit.category, name: hit.name, offsetHex: rva, offsetDec: hexToDec(rva),
        type: 'Method RVA', fieldOrMethod: line, className: header, desc: hit.desc,
        scanAob: hit.rvaOnly ? 'N/A (RVA Only)' : 'N/A (Drop libil2cpp.so to scan)',
        replaceAob: bytes.replaceAob, altReplaceAob: bytes.altReplaceAob,
        scanByteCount: hit.rvaOnly ? 0 : 64, rawRva: rva, rvaOnly: hit.rvaOnly
      });
    });

    // Clothes: AvatarWardrobeData.get_EffectForceShow() RVA. The actual
    // TypeInfo slot address is decoded from libil2cpp.so in
    // applySoData (same technique as InitBase); dump-only runs simply
    // carry the RVA along on the result.
    let wardrobeEffectRva = null;
    (candidateMethods || []).forEach(cm => {
      if (wardrobeEffectRva) return;
      const header = String(cm[0]), line = String(cm[1]);
      if (header.includes('class AvatarWardrobeData ') || header.includes('class AvatarWardrobeData :')) {
        const idx = line.indexOf('(');
        if (idx < 0) return;
        const before = line.slice(0, idx).trim().split(/\s+/).filter(Boolean);
        if (before[before.length - 1] === 'get_EffectForceShow') wardrobeEffectRva = cm[2];
      }
    });

    // Detach retained strings from the dump text (slices) so the ~140MB
    // source text can be released after analysis.
    function flatEntry(e) {
      for (const k in e) { if (typeof e[k] === 'string') e[k] = flatStr(e[k]); }
      return e;
    }
    bones.forEach(flatEntry); coreOffsets.forEach(flatEntry); patches.forEach(flatEntry);

    return { is64Bit, detectedArch, bones, coreOffsets, patches, wardrobeEffectRva };
  }

  /* ---------------- dump.cs parser ---------------- */
  function detectMatchWeapon(text) {
    let matchClass = null, weaponClass = null;
    const mm = text.match(/(?:^|\n)\s*(?:protected|public|private)\s+([A-Za-z0-9_]+)\s+m_Match;/);
    if (mm) matchClass = mm[1];
    const wm = text.match(/(?:^|\n)\s*(?:protected|public|private)\s+([A-Za-z0-9_]+)\s+ActiveUISightingWeapon;/);
    if (wm) weaponClass = wm[1];
    return { matchClass, weaponClass };
  }

  async function parseDump(text, mode, soElf, unityElf) {
    const t0 = performance.now();
    const detected = detectMatchWeapon(text);
    const fieldClasses = CANDIDATE_FIELD_CLASSES.slice();
    if (detected.matchClass && !fieldClasses.includes(detected.matchClass)) fieldClasses.push(detected.matchClass);
    if (detected.weaponClass && !fieldClasses.includes(detected.weaponClass)) fieldClasses.push(detected.weaponClass);

    let archGuess64 = false, archSeen = false;
    const playerFields = [], candidateFields = [], candidateMethods = [];
    // Full structural class graph (name -> bases + ordered fields) used by
    // the generic resolver; built for every class in the loaded dump.
    const classList = [];
    const classByName = new Map();
    let curClsEntry = null;
    let currentClass = '', inPlayer = false, lastRva = null, currentLocalPlayerRva = null;
    const offRe = /\/\/\s*(0x[0-9A-Fa-f]+)/;
    const rvaRe = /RVA:\s*(0x[0-9A-Fa-f]+)/;
    const vaRe = /\bVA:\s*(0x[0-9A-Fa-f]+)/;
    const visRe = /^(protected |public |private |internal )/;

    // Scan lines directly out of the text (indexOf-driven) instead of
    // materializing a split() array of ~2M strings: much lower memory.
    const textLen = text.length;
    let scanPos = 0, lineNo = 0;
    while (scanPos < textLen) {
      let nl = text.indexOf('\n', scanPos);
      if (nl < 0) nl = textLen;
      const raw = text.slice(scanPos, nl);
      scanPos = nl + 1;
      lineNo++;
      if (lineNo % 25000 === 0) {
        const pct = Math.min(100, Math.round(100 * scanPos / textLen));
        setProgress(5 + Math.floor(45 * scanPos / textLen), 'Parsing dump.cs (' + pct + '%)...');
        await new Promise(r => setTimeout(r, 0));
      }
      const t = raw.trim();
      if (!t) continue;

      if (!archSeen && t.startsWith('// RVA:') && t.includes('VA:')) {
        const m = t.match(vaRe);
        if (m) { archGuess64 = (m[1].length - 2) > 8; archSeen = true; }
      }
      if (/^(public|internal|private|protected)(\s+(static|abstract|sealed|partial))*\s+class\s+/.test(t) && !t.startsWith('//')) {
        currentClass = t.split('{')[0].trim();
        inPlayer = t.includes('class Player ') || t.includes('class Player :');
        const nmMatch = currentClass.match(/class\s+([^\s:{]+)/);
        curClsEntry = {
          name: nmMatch ? nmMatch[1] : currentClass,
          header: currentClass,
          bases: parseBases(currentClass),
          fields: [] // [name, type, offHex] in dump order
        };
        classList.push(curClsEntry);
        if (!classByName.has(curClsEntry.name)) classByName.set(curClsEntry.name, curClsEntry);
      } else if (t.startsWith('}') && inPlayer && t.length < 3) {
        inPlayer = false;
      }
      if (t.includes('RVA:') || t.includes('Offset:')) {
        const m = t.match(rvaRe);
        if (m) lastRva = m[1];
      }
      // Player fields (bones source)
      if (inPlayer && t.includes('// 0x') && (t.startsWith('protected ') || t.startsWith('public ') || t.startsWith('private '))) {
        const m = t.match(offRe);
        if (m) {
          const toks = t.split('//')[0].trim().split(/[\s;]+/).filter(Boolean);
          if (toks.length >= 3) playerFields.push([toks[toks.length - 1], toks[1], m[1]]);
        }
      }
      if (t.includes('CurrentLocalPlayer()') && lastRva) currentLocalPlayerRva = lastRva;

      const isCandFieldClass = inPlayer || fieldClasses.some(c => currentClass.includes(c));
      if (isCandFieldClass && t.includes('// 0x') && visRe.test(t)) {
        const m = t.match(offRe);
        if (m) candidateFields.push([currentClass, t, m[1]]);
      }
      // Structural class graph: record every field of every class in dump
      // order (visibility word skipped, modifiers stripped, name = last
      // token, type = remaining tokens with ", " collapsed).
      if (curClsEntry && t.includes('// 0x') && visRe.test(t)) {
        const m = t.match(offRe);
        if (m) {
          const body = t.split('//')[0].trim().replace(/;$/, '').trim();
          if (!body.includes('(')) {
            const toks = body.split(/\s+/).filter(Boolean);
            if (toks.length >= 3) {
              const fname = toks[toks.length - 1];
              let rest = toks.slice(1);
              while (rest.length && ['static', 'readonly', 'volatile', 'const', 'sealed', 'unsafe', 'extern'].includes(rest[0])) rest = rest.slice(1);
              if (rest.length >= 2 && fname) {
                const ftype = rest.slice(0, -1).join(' ').replace(/,\s+/g, ',');
                if (ftype) curClsEntry.fields.push([fname, ftype, m[1]]);
              }
            }
          }
        }
      }
      const isCandMethodClass = inPlayer || CANDIDATE_METHOD_CLASSES.some(c => currentClass.includes(c)) || t.includes('ResetGuest');
      if (isCandMethodClass && t.includes('(') && t.includes(')') && !t.startsWith('//') && lastRva) {
        candidateMethods.push([currentClass, t, lastRva]);
        if (t.includes('Player CurrentLocalPlayer()') && (currentClass.includes('GameFacade') || currentClass === 'Global')) {
          currentLocalPlayerRva = lastRva;
        }
      }
      // No persistent search index is retained (it cost ~200MB for large
      // dumps); manual search scans the dump text on demand in runSearch.
    }

    let is64Bit;
    if (soElf) is64Bit = soElf.is64;
    else if (mode === 'v8_normal' || mode === 'v8_max') is64Bit = true;
    else if (mode === 'v7_normal') is64Bit = false;
    else is64Bit = archSeen ? archGuess64 : true;

    setProgress(55, 'Resolving bones & offsets locally...');
    await new Promise(r => setTimeout(r, 0));
    const resolved = resolveLocal(is64Bit, playerFields, candidateFields, candidateMethods, {
      classList, classByName, matchClass: detected.matchClass, weaponClass: detected.weaponClass
    });
    const result = {
      is64Bit: resolved.is64Bit, detectedArch: resolved.detectedArch,
      bones: resolved.bones, coreOffsets: resolved.coreOffsets, patches: resolved.patches,
      wardrobeEffectRva: resolved.wardrobeEffectRva,
      currentLocalPlayerRva, elapsedSeconds: 0, allEntries: [], searchIndex: []
    };
    if (soElf) await applySoData(result, soElf, currentLocalPlayerRva);
    if (unityElf) await applyUnityData(result, unityElf);
    result.allEntries = result.bones.concat(result.coreOffsets, result.patches);
    result.elapsedSeconds = (performance.now() - t0) / 1000;
    return result;
  }

  /* ---------------- libil2cpp.so dynamic data ---------------- */
  function upsertCore(result, entry, mode) {
    const found = result.coreOffsets.find(c => c.name === entry.name);
    if (found) { Object.assign(found, entry); return found; }
    if (mode === 'unshift') result.coreOffsets.unshift(entry);
    else result.coreOffsets.push(entry);
    return entry;
  }
  async function applySoData(result, soElf, clientRva) {
    setProgress(75, 'Reading Scan AOBs from libil2cpp.so...');
    const targetRvaHex = result.currentLocalPlayerRva || clientRva;
    let initBaseFile = null, initBaseVaddr = null;
    try {
      if (result.is64Bit) {
        const target = targetRvaHex ? parseInt(targetRvaHex, 16) : 119263500;
        const words = await soElf.readRawWords(target, 64);
        for (let i = 0; i < words.length - 1; i++) {
          const addr = decodeAdrpAdd(target + i * 4, words[i], words[i + 1]);
          if (addr && addr > 16777216) {
            initBaseFile = decToHex(addr, 8); initBaseVaddr = decToHex(addr, 8);
            break;
          }
        }
      } else {
        const target = targetRvaHex ? parseInt(targetRvaHex, 16) : 107051332;
        const foff = soElf.vaddrToFileOffset(target);
        const words = await soElf.readRawWords(foff, 256);
        const decoded = decodeArmv7(target, words);
        if (decoded && decoded > 16777216) {
          initBaseFile = decToHex(soElf.vaddrToFileOffset(decoded));
          initBaseVaddr = decToHex(decoded);
        }
      }
    } catch (e) { console.warn('Dynamic InitBase decode warning:', e); }

    let scriptPtr = null;
    if (initBaseFile) {
      try {
        if (soElf.is64 && initBaseVaddr && soElf.findRelocTarget) {
          const rel = await soElf.findRelocTarget(parseInt(initBaseVaddr, 16));
          if (rel && rel > 0) scriptPtr = decToHex(rel, 8);
        }
        if (!scriptPtr) {
          const w = await soElf.readRawWords(parseInt(initBaseFile, 16), 1);
          if (w && w.length && w[0] > 0) scriptPtr = decToHex(w[0]);
        }
      } catch (e) { console.warn('Dynamic GameFacade_Script read warning:', e); }
    }

    const ptrType = result.is64Bit ? 'uint64_t' : 'uint32_t';
    if (initBaseFile) {
      upsertCore(result, { category: 'Engine', name: 'InitBase', offsetHex: initBaseVaddr || initBaseFile, offsetDec: hexToDec(initBaseVaddr || initBaseFile), type: ptrType, fieldOrMethod: 'InitBase', className: 'Global', desc: 'Global TypeInfo / GameFacade table pointer (Dynamically decoded from libil2cpp.so)' }, 'unshift');
      upsertCore(result, { category: 'Engine', name: 'InitBase_VAddr', offsetHex: initBaseVaddr || initBaseFile, offsetDec: hexToDec(initBaseVaddr || initBaseFile), type: ptrType, fieldOrMethod: 'InitBase_VAddr', className: 'Global', desc: 'Runtime Virtual Address of InitBase table in memory (vaddr)' }, 'push');
      upsertCore(result, { category: 'Engine', name: 'InitBase_File', offsetHex: initBaseFile, offsetDec: hexToDec(initBaseFile), type: ptrType, fieldOrMethod: 'InitBase_File', className: 'Global', desc: 'Raw ELF file offset in libil2cpp.so binary (file offset)' }, 'push');
      if (scriptPtr) {
        upsertCore(result, { category: 'Engine', name: 'GameFacade_Script', offsetHex: scriptPtr, offsetDec: hexToDec(scriptPtr), type: ptrType, fieldOrMethod: 'GameFacade_Script', className: 'Global', desc: 'GameFacade type info script pointer (Il2CppClass* dynamically read)' }, 'push');
      }
    }

    // Clothes: AvatarWardrobeData TypeInfo slot, decoded from the
    // get_EffectForceShow() prologue in libil2cpp.so (the slot passed
    // to il2cpp_runtime_class_init -- same technique as InitBase).
    try {
      const wardrobeRvaHex = result.wardrobeEffectRva;
      if (wardrobeRvaHex) {
        const wTarget = parseInt(wardrobeRvaHex, 16);
        let clothesAddr = null, dbgWords = null, dbgOff = null;
        if (result.is64Bit) {
          dbgOff = wTarget;
          const words = await soElf.readRawWords(wTarget, 256);
          dbgWords = words;
          clothesAddr = decodeWardrobeArm64(wTarget, words);
        } else {
          const foff = soElf.vaddrToFileOffset(wTarget);
          dbgOff = foff;
          const words = await soElf.readRawWords(foff, 1024);
          dbgWords = words;
          clothesAddr = decodeWardrobeArmv7(wTarget, words);
        }
        if (!clothesAddr) {
          console.warn('Clothes decode warning: no TypeInfo slot found for wardrobe RVA ' + wardrobeRvaHex);
          try {
            console.log('Clothes debug: fileOffset=0x' + dbgOff.toString(16).toUpperCase() + ' segments=' + JSON.stringify(soElf.segments));
            console.log('Clothes debug first words: ' + dbgWords.slice(0, 32).map(w => '0x' + (w >>> 0).toString(16).toUpperCase().padStart(8, '0')).join(' '));
          } catch (e2) { /* debug only */ }
        }
        if (clothesAddr && clothesAddr > 16777216) {
          const clothesHex = decToHex(clothesAddr);
          upsertCore(result, { category: 'Engine', name: 'Clothes', offsetHex: clothesHex, offsetDec: hexToDec(clothesHex), type: ptrType, fieldOrMethod: 'get_EffectForceShow', className: 'AvatarWardrobeData', desc: 'AvatarWardrobeData TypeInfo slot (Dynamically decoded from libil2cpp.so get_EffectForceShow)' }, 'push');
        }
      }
    } catch (e) { console.warn('Clothes decode warning:', e); }

    const scanLen = getScanLength();
    for (const p of result.patches) {
      if (p.rvaOnly) continue;
      try {
        const foff = soElf.vaddrToFileOffset(p.offsetDec);
        p.scanAob = await soElf.readBytes(foff, scanLen);
        const n = p.scanAob.trim().split(/\s+/).filter(Boolean).length;
        if (n > 0 && !p.scanAob.includes('Error')) p.scanByteCount = n;
      } catch (e) { p.scanAob = 'Read Error'; }
    }
  }

  // Decodes Camera Projection/View matrix offsets from libunity.so by
  // replicating the manual IDA chain:
  //   string "UnityEngine.Camera::get_worldToCameraMatrix_Injected"
  //   -> registration wrapper (2nd arg = callback|1)
  //   -> callback body direct BL/BLX helper
  //   -> helper returns a1 + X   (X found from ADD-immediate patterns)
  //   Projection = X + 64, ViewMatrix = X + 128
  function decodeUnityCamera(bytes, segments, is64, dbg) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const segs = segments || [];
    function u16o(o) { return (o >= 0 && o + 2 <= bytes.length) ? dv.getUint16(o, true) : -1; }
    function u32o(o) { return (o >= 0 && o + 4 <= bytes.length) ? dv.getUint32(o, true) : -1; }
    function off2va(off) { for (const s of segs) { if (off >= s.offset && off < s.offset + s.filesz) return s.vaddr + (off - s.offset); } return off; }
    function va2off(va) { for (const s of segs) { if (va >= s.vaddr && va < s.vaddr + s.filesz) return s.offset + (va - s.vaddr); } return -1; }
    const execSegs = segs.filter(s => s.flags === undefined || (s.flags & 1));
    const scanSegs = execSegs.length ? execSegs : segs;
    function inExec(va) { return scanSegs.some(s => va >= s.vaddr && va < s.vaddr + s.filesz); }
    function u16v(va) { return u16o(va2off(va)); }
    function u32v(va) { return u32o(va2off(va)); }
    function align4(x) { return x & ~3; }
    function log() { if (dbg) dbg.push(Array.prototype.slice.call(arguments).join(' ')); }

    // ---- 1) locate the icall registration string ----
    const needle = 'UnityEngine.Camera::get_worldToCameraMatrix_Injected';
    let strOff = -1;
    for (let i = 0; i + needle.length <= bytes.length; i++) {
      if (bytes[i] !== 0x55 || bytes[i + 1] !== 0x6E) continue; // 'Un'
      let ok = true;
      for (let j = 2; j < needle.length; j++) { if (bytes[i + j] !== needle.charCodeAt(j)) { ok = false; break; } }
      if (ok) { strOff = i; break; }
    }
    if (strOff < 0) { log('unity: string not found'); return null; }
    const strVa = off2va(strOff);
    log('unity: string VA 0x' + strVa.toString(16));

    return is64 ? decodeUnityArm64() : decodeUnityArmv7();

    /* ================= ARMv7 ================= */
    function decodeUnityArmv7() {
      function thumbLen(hw1) { const t = hw1 >> 11; return (t === 29 || t === 30 || t === 31) ? 4 : 2; }
      function imm12w(hw1, hw2) { return (((hw1 >> 10) & 1) << 11) | (((hw2 >> 12) & 7) << 8) | (hw2 & 0xFF); }

      function thumbLdrLit(va) {
        const hw1 = u16v(va); if (hw1 < 0) return null;
        if ((hw1 & 0xF800) === 0x4800) {
          const pool = align4(va + 4) + (hw1 & 0xFF) * 4;
          const delta = u32v(pool); if (delta < 0) return null;
          return { rt: (hw1 >> 8) & 7, delta, len: 2 };
        }
        if (hw1 === 0xF8DF || hw1 === 0xF85F) {
          const hw2 = u16v(va + 2); if (hw2 < 0) return null;
          const imm = hw2 & 0xFFF;
          const pool = hw1 === 0xF8DF ? align4(va + 4) + imm : align4(va + 4) - imm;
          const delta = u32v(pool); if (delta < 0) return null;
          return { rt: (hw2 >> 12) & 15, delta, len: 4 };
        }
        return null;
      }
      function thumbResolveDelta(vaLdr, lit) {
        let va = vaLdr + lit.len;
        for (let k = 0; k < 5; k++) {
          const hw1 = u16v(va); if (hw1 < 0) return null;
          const hw2 = u16v(va + 2);
          if ((hw1 & 0xFF00) === 0x4400) { // ADDreg16 Rd,Rm
            const rm = (hw1 >> 3) & 15, rd = (((hw1 >> 7) & 1) * 8) + (hw1 & 7);
            if (rm === 15 && rd === lit.rt) return { value: (va + 4 + lit.delta) >>> 0, reg: rd, addVa: va };
          } else if (hw2 >= 0 && (hw1 & 0xFFF0) === 0xFB00) { // ADD.W reg
            const rn = hw1 & 15, rm = hw2 & 15, rd = (hw2 >> 8) & 15;
            if (rd === lit.rt && ((rn === 15 && rm === lit.rt) || (rn === lit.rt && rm === 15)))
              return { value: (va + 4 + lit.delta) >>> 0, reg: rd, addVa: va };
          } else if (hw2 >= 0 && ((hw1 & 0xFBF0) === 0xF100 || (hw1 & 0xFBF0) === 0xF1A0) && (hw1 & 0xF) === lit.rt && ((hw2 >> 8) & 15) === lit.rt) {
            const base = align4(va + 4) + lit.delta, imm = imm12w(hw1, hw2);
            const value = ((hw1 & 0xFBF0) === 0xF100 ? base + imm : base - imm) >>> 0;
            return { value, reg: lit.rt, addVa: va };
          }
          va += thumbLen(hw1);
        }
        return null;
      }
      function findThumbXref(target) {
        for (const s of scanSegs) {
          const end = s.vaddr + s.filesz;
          for (let va = s.vaddr; va < end - 2; va += 2) {
            const lit = thumbLdrLit(va); if (!lit) continue;
            const r = thumbResolveDelta(va, lit);
            if (r && r.value === target) return { ldrVa: va, reg: r.reg };
          }
        }
        return null;
      }
      function armLdrLit(va) {
        const w = u32v(va); if (w < 0) return null;
        if (((w >> 20) & 0xEF) !== 0x51) return null; // LDR imm, Rn=PC below
        if (((w >> 16) & 15) !== 15) return null;
        const up = (w >> 23) & 1, imm = w & 0xFFF;
        const pool = va + 8 + (up ? imm : -imm);
        const delta = u32v(pool); if (delta < 0) return null;
        return { rt: (w >> 12) & 15, delta };
      }
      function armResolveDelta(vaLdr, lit) {
        for (let k = 1; k <= 3; k++) {
          const va = vaLdr + k * 4, w2 = u32v(va); if (w2 < 0) return null;
          if (((w2 >> 25) & 1) === 0 && ((w2 >> 21) & 15) === 4 && ((w2 >> 16) & 15) === 15 && (w2 & 15) === lit.rt)
            return { value: (va + 8 + lit.delta) >>> 0, reg: (w2 >> 12) & 15, addVa: va };
        }
        return null;
      }
      function findArmXref(target) {
        for (const s of scanSegs) {
          const end = s.vaddr + s.filesz;
          for (let va = s.vaddr; va < end - 4; va += 4) {
            const lit = armLdrLit(va); if (!lit) continue;
            const r = armResolveDelta(va, lit);
            if (r && r.value === target) return { ldrVa: va, reg: r.reg };
          }
        }
        return null;
      }
      function wrapperCallback(xrefLdrVa, armMode) {
        for (let d = 0; d < 0x48; d += armMode ? 4 : 2) {
          const va = xrefLdrVa + d;
          const lit = armMode ? armLdrLit(va) : thumbLdrLit(va); if (!lit) continue;
          const r = armMode ? armResolveDelta(va, lit) : thumbResolveDelta(va, lit); if (!r) continue;
          if (r.value === strVa) continue;
          const cb = r.value & ~1;
          if (cb !== strVa && inExec(cb)) { log('unity: callback 0x' + cb.toString(16) + ' (raw 0x' + r.value.toString(16) + ')'); return cb; }
        }
        return -1;
      }
      function thumbCalls(cbVa, maxBytes) {
        const out = []; let va = cbVa; const end = cbVa + maxBytes;
        let seenEpi = false;
        while (va < end) {
          const hw1 = u16v(va); if (hw1 < 0) break;
          const hw2p = u16v(va + 2);
          // function boundary: epilogue seen, then a fresh prologue -> stop
          if (seenEpi) {
            const isPro = (hw1 === 0xE92D && hw2p >= 0 && (hw2p & 0x4000)) || ((hw1 & 0xFE00) === 0xB400 && (hw1 & 0x100));
            if (isPro) break;
          }
          if (hw1 === 0x4770 || (hw1 & 0xFF00) === 0xBD00 || (hw1 === 0xE8BD && hw2p >= 0 && (hw2p & 0x8000))) seenEpi = true;
          if ((hw1 & 0xF800) === 0xF000) {
            const hw2 = u16v(va + 2);
            if (hw2 >= 0) {
              const cls = hw2 & 0xD000; // 0xD000=BL(Thumb), 0xC000=BLX(ARM), 0x9000=B.W
              if (cls === 0xD000 || cls === 0xC000) {
                const S = (hw1 >> 10) & 1, imm10 = hw1 & 0x3FF;
                const J1 = (hw2 >> 13) & 1, J2 = (hw2 >> 11) & 1;
                const I1 = (J1 ^ S) ^ 1, I2 = (J2 ^ S) ^ 1;
                let imm = (S << 24) | (I1 << 23) | (I2 << 22) | (imm10 << 12) | ((hw2 & 0x7FF) << 1);
                if (S) imm -= (1 << 25);
                let tgt = (va + 4 + imm) >>> 0;
                if (cls === 0xC000) tgt &= ~3; // BLX to ARM: word-aligned target
                out.push({ va, kind: cls === 0xD000 ? 'BL' : 'BLX', target: tgt & ~1 });
              }
            }
            va += 4;
          } else va += 2;
        }
        return out;
      }
      function armCalls(cbVa, maxBytes) {
        const out = [];
        for (let va = cbVa; va < cbVa + maxBytes; va += 4) {
          const w = u32v(va); if (w < 0) break;
          if (((w >> 28) & 15) === 14 && ((w >> 24) & 15) === 11) {
            let imm = w & 0xFFFFFF; if (imm & 0x800000) imm -= 0x1000000;
            out.push({ va, kind: 'BL', target: (va + 8 + (imm << 2)) >>> 0 });
          }
        }
        return out;
      }
      function armImmVal(w) {
        const imm8 = w & 0xFF, rot = ((w >> 8) & 15) * 2;
        return rot ? (((imm8 >>> rot) | (imm8 << (32 - rot))) >>> 0) : imm8;
      }
      function analyzeHelperArm(va) {
        const a1cands = new Set([0]);
        for (let i = 0; i < 12; i++) {
          const w = u32v(va + i * 4); if (w < 0) break;
          if (((w >> 21) & 15) === 13 && ((w >> 25) & 7) === 0 && ((w >> 16) & 15) === 0 && ((w >> 4) & 0xFF) === 0 && (w & 15) === 0) {
            const rd = (w >> 12) & 15; if (rd !== 0) a1cands.add(rd);
          }
        }
        let best = null;
        for (const a1reg of a1cands) {
          const counts = new Map(), retHit = new Set(); let guard = 0;
          for (let off = 0; off < 0x240; off += 4) {
            const w = u32v(va + off); if (w < 0) break;
            const rn16 = (w >> 16) & 15;
            if (((w >> 26) & 3) === 1 && ((w >> 25) & 1) === 0 && ((w >> 22) & 1) === 1 && ((w >> 20) & 1) === 1 && (rn16 === a1reg || rn16 === 0)) {
              if ((w & 0xFFF) > 0x100) guard++; // LDRB [a1,#big] lazy-init guard
            }
            if (((w >> 25) & 1) === 1 && ((w >> 21) & 15) === 4 && rn16 === a1reg) {
              const imm = armImmVal(w), rd = (w >> 12) & 15;
              if (imm >= 8 && imm <= 4096 && (imm & 3) === 0) {
                counts.set(imm, (counts.get(imm) || 0) + 1);
                if (rd === 0) retHit.add(imm);
              }
            }
            if ((w & 0x0FFFFFFF) === 0x012FFF1E) break; // BX LR
            if (((w >> 20) & 0xFF) === 0x8B && rn16 === 13 && (w & 0x8000)) break; // LDMIA SP!,{...,PC}
          }
          log('unity: helperArm 0x' + va.toString(16) + ' a1reg=' + a1reg + ' counts=' + JSON.stringify(Array.from(counts)) + ' ret=' + JSON.stringify(Array.from(retHit)) + ' guard=' + guard);
          for (const entry of counts) {
            const imm = entry[0], c = entry[1];
            const score = c * 10 + (retHit.has(imm) ? 6 : 0) + guard * 2;
            if (!best || score > best.score) best = { imm, score, count: c, a1reg, guard };
          }
        }
        return best;
      }
      function analyzeHelperThumb(va) {
        const a1cands = new Set([0]);
        let v0 = va;
        for (let i = 0; i < 12; i++) {
          const hw = u16v(v0); if (hw < 0) break;
          if ((hw & 0xFF00) === 0x4600) {
            const rm = (hw >> 3) & 15, rd = (((hw >> 7) & 1) * 8) + (hw & 7);
            if (rm === 0 && rd !== 0) a1cands.add(rd);
          }
          v0 += thumbLen(hw);
        }
        let best = null;
        for (const a1reg of a1cands) {
          const counts = new Map(), retHit = new Set(); let guard = 0;
          let v = va; const end = va + 0x240;
          while (v < end) {
            const hw1 = u16v(v); if (hw1 < 0) break;
            const hw2 = u16v(v + 2);
            const is32b = thumbLen(hw1) === 4;
            if (is32b && hw2 >= 0) {
              if ((hw1 & 0xFBF0) === 0xF100 || (hw1 & 0xFBF0) === 0xF110) { // ADDW / ADD.Ws imm12
                if ((hw1 & 15) === a1reg) {
                  const imm = imm12w(hw1, hw2), rd = (hw2 >> 8) & 15;
                  if (imm >= 8 && imm <= 4096 && (imm & 3) === 0) {
                    counts.set(imm, (counts.get(imm) || 0) + 1);
                    if (rd === 0) retHit.add(imm);
                  }
                }
              }
              if ((hw1 & 0xFFF0) === 0xF890) { // LDRB.W imm12 guard
                const rn = hw1 & 15;
                if ((rn === a1reg || rn === 0) && (hw2 & 0xFFF) > 0x100) guard++;
              }
              if (hw1 === 0xE8BD && (hw2 & 0x8000)) break; // POP.W {pc}
            } else {
              if ((hw1 & 0xF800) === 0x3000) { // ADDS Rd,#imm8
                const rd = (hw1 >> 8) & 7, imm = hw1 & 0xFF;
                if (rd === a1reg && imm >= 8 && (imm & 3) === 0) {
                  counts.set(imm, (counts.get(imm) || 0) + 1);
                  if (rd === 0) retHit.add(imm);
                }
              }
              if (hw1 === 0x4770) break; // BX LR
              if ((hw1 & 0xFF00) === 0xBD00) break; // POP {pc}
            }
            v += thumbLen(hw1);
          }
          for (const entry of counts) {
            const imm = entry[0], c = entry[1];
            const score = c * 10 + (retHit.has(imm) ? 6 : 0) + guard * 2;
            if (!best || score > best.score) best = { imm, score, count: c, a1reg, guard };
          }
        }
        return best;
      }
      function tryChain(cbVa, armCb) {
        const calls = armCb ? armCalls(cbVa, 0x800) : thumbCalls(cbVa, 0x800);
        let best = null;
        const seen = new Set();
        for (const c of calls) {
          if (!inExec(c.target) || seen.has(c.target)) continue;
          seen.add(c.target);
          const h = c.kind === 'BLX' ? analyzeHelperArm(c.target) : analyzeHelperThumb(c.target);
          log('unity: cb call 0x' + c.va.toString(16) + ' ' + c.kind + ' -> 0x' + c.target.toString(16) + ' helper=' + (h ? ('imm=0x' + h.imm.toString(16) + ' score=' + h.score + ' count=' + h.count) : 'none'));
          if (h && (!best || h.score > best.score)) best = { imm: h.imm, score: h.score, helperVa: c.target };
        }
        return best && best.score >= 16 ? best : null;
      }

      // Thumb path first (the usual Unity layout), then ARM fallback.
      let xref = findThumbXref(strVa), cbVa = xref ? wrapperCallback(xref.ldrVa, false) : -1;
      let best = cbVa > 0 ? tryChain(cbVa, false) : null;
      if (!best) {
        xref = findArmXref(strVa);
        cbVa = xref ? wrapperCallback(xref.ldrVa, true) : -1;
        best = cbVa > 0 ? tryChain(cbVa, true) : null;
      }
      if (!best) { log('unity: ARMv7 chain failed'); return null; }
      log('unity: helper 0x' + best.helperVa.toString(16) + ' X=0x' + best.imm.toString(16));
      return { x: best.imm, proj: best.imm + 64, view: best.imm + 128, strVa, cbVa, helperVa: best.helperVa };
    }

    /* ================= ARM64 (best effort) ================= */
    function decodeUnityArm64() {
      function adrpAddValue(va, w) {
        if (((w >> 24) & 0x1F) !== 16) return null; // op=1 ADRP (bits28-24 = 10000 with bit31=1)
        if (((w >> 31) & 1) !== 1) return null;
        const rd = w & 31;
        let imm = (((w >> 3) & 0x1FFFFC) | ((w >> 29) & 3)) << 12;
        if (imm & (1 << 32)) imm -= (1 << 33);
        const page = ((va & ~0xFFF) + imm) >>> 0;
        let v = va + 4;
        for (let k = 0; k < 4; k++) {
          const w2 = u32v(v); if (w2 < 0) return null;
          if (((w2 >> 23) & 0x1FF) === 0x122 || ((w2 >> 23) & 0x1FF) === 0x022) { // ADD imm (64/32)
            if (((w2 >> 5) & 31) === rd) {
              let io = (w2 >> 10) & 0xFFF; if ((w2 >> 22) & 1) io <<= 12;
              return { value: (page + io) >>> 0, reg: w2 & 31, addVa: v };
            }
          }
          v += 4;
        }
        return null;
      }
      function findXref64(target) {
        for (const s of scanSegs) {
          const end = s.vaddr + s.filesz;
          for (let va = s.vaddr; va < end - 4; va += 4) {
            const w = u32v(va); if (w < 0) continue;
            if (((w >> 31) & 1) !== 1 || ((w >> 24) & 0x1F) !== 16) continue;
            const r = adrpAddValue(va, w);
            if (r && r.value === target) return { ldrVa: va, reg: r.reg };
          }
        }
        return null;
      }
      const xref = findXref64(strVa);
      if (!xref) { log('unity64: xref not found'); return null; }
      let cbVa = -1;
      for (let va = xref.ldrVa; va < xref.ldrVa + 0x40; va += 4) {
        const w = u32v(va); if (w < 0) continue;
        if (((w >> 31) & 1) !== 1 || ((w >> 24) & 0x1F) !== 16) continue;
        const r = adrpAddValue(va, w);
        if (r && r.value !== strVa && inExec(r.value)) { cbVa = r.value; break; }
      }
      if (cbVa < 0) { log('unity64: callback not found'); return null; }
      log('unity64: callback 0x' + cbVa.toString(16));
      let best = null;
      const seen = new Set();
      for (let va = cbVa; va < cbVa + 0x800; va += 4) {
        const w = u32v(va); if (w < 0) break;
        if (((w >> 26) & 0x3F) !== 0x25) continue; // BL
        let imm = w & 0x3FFFFFF; if (imm & 0x2000000) imm -= 0x4000000;
        const tgt = (va + (imm << 2)) >>> 0;
        if (!inExec(tgt) || seen.has(tgt)) continue;
        seen.add(tgt);
        // helper: ADD X0,Xn,#imm near RET, Xn in {X0, callee-saved}
        const counts = new Map(); let retImm = -1;
        for (let hv = tgt; hv < tgt + 0x240; hv += 4) {
          const hw = u32v(hv); if (hw < 0) break;
          if (hw === 0xD65F03C0) { if (retImm < 0) retImm = 0; break; }
          if (((hw >> 23) & 0x1FF) === 0x122 || ((hw >> 23) & 0x1FF) === 0x022) {
            const rn = (hw >> 5) & 31, rd = hw & 31;
            let io = (hw >> 10) & 0xFFF; if ((hw >> 22) & 1) io <<= 12;
            if ((rn === 0 || (rn >= 19 && rn <= 28)) && io >= 8 && io <= 8192 && (io & 3) === 0) {
              counts.set(io, (counts.get(io) || 0) + 1);
              if (rd === 0) retImm = io;
            }
          }
        }
        for (const entry of counts) {
          const imm = entry[0], c = entry[1];
          const score = c * 10 + (retImm === imm ? 6 : 0);
          log('unity64: helper 0x' + tgt.toString(16) + ' imm=0x' + imm.toString(16) + ' score=' + score);
          if (!best || score > best.score) best = { imm, score, helperVa: tgt };
        }
      }
      if (!best || best.score < 16) { log('unity64: chain failed'); return null; }
      return { x: best.imm, proj: best.imm + 64, view: best.imm + 128, strVa, cbVa, helperVa: best.helperVa };
    }
  }

  /* ---------------- libunity.so camera matrices ---------------- */
  async function applyUnityData(result, unityElf) {
    try {
      const bytes = new Uint8Array(await unityElf.file.arrayBuffer());
      const dbg = [];
      const dec = decodeUnityCamera(bytes, unityElf.segments, unityElf.is64, dbg);
      if (!dec) {
        console.warn('libunity decode warning: Projection Matrix / ViewMatrix not found');
        try { console.log('Unity decode debug:\n' + dbg.join('\n')); } catch (e) { /* debug only */ }
        return;
      }
      const projHex = decToHex(dec.proj), viewHex = decToHex(dec.view);
      upsertCore(result, { category: 'Camera', name: 'Projection Matrix', offsetHex: projHex, offsetDec: hexToDec(projHex), type: 'int32_t', fieldOrMethod: 'get_worldToCameraMatrix_Injected', className: 'Camera', desc: 'Camera projection matrix offset (decoded from libunity.so worldToCamera helper a1+0x' + dec.x.toString(16).toUpperCase() + ')' }, 'push');
      upsertCore(result, { category: 'Camera', name: 'ViewMatrix', offsetHex: viewHex, offsetDec: hexToDec(viewHex), type: 'int32_t', fieldOrMethod: 'get_worldToCameraMatrix_Injected', className: 'Camera', desc: 'Camera view (worldToCameraMatrix) offset (decoded from libunity.so)' }, 'push');
    } catch (e) { console.warn('libunity decode warning:', e); }
  }

  /* ---------------- rendering ---------------- */
  function matchesFilter(parts) {
    if (!state.filterQuery) return true;
    const q = state.filterQuery.toLowerCase();
    return parts.join(' ').toLowerCase().includes(q);
  }
  function copyBtn(text, label) {
    return '<button class="btn-copy-chip" data-copy="' + esc(text) + '" title="' + esc(label || 'Copy') + '">COPY</button>';
  }
  function render(result) {
    if (!result) return;
    // bones
    const brow = result.bones.filter(b => matchesFilter([b.name, b.offsetHex, b.type, b.desc, b.fieldOrMethod]));
    el.bonesTbody.innerHTML = brow.length ? brow.map(b =>
      '<tr><td><strong>' + esc(b.name) + '</strong></td>' +
      '<td><span class="hex-chip" data-copy="' + esc(b.offsetHex) + '" title="Click to copy">' + esc(b.offsetHex) + '</span></td>' +
      '<td><span class="text-secondary">' + (b.offsetDec || '-') + '</span></td>' +
      '<td><span class="type-text">' + esc(b.type) + '</span></td>' +
      '<td><span class="text-secondary">' + esc(b.desc) + '</span></td>' +
      '<td>' + copyBtn(b.offsetHex, 'Copy ' + b.name + ' offset') + '</td></tr>').join('')
      : '<tr class="empty-row"><td colspan="6">' + (result.bones.length ? 'No bones match the current filter.' : 'No Player Transform / ITransformNode fields found (need at least 21).') + '</td></tr>';

    const crow = result.coreOffsets.filter(c => matchesFilter([c.category, c.name, c.offsetHex, c.type, c.className, c.desc, c.fieldOrMethod]));
    el.coreTbody.innerHTML = crow.length ? crow.map(c =>
      '<tr><td><span class="type-text">' + esc(c.category) + '</span></td>' +
      '<td><strong>' + esc(c.name) + '</strong></td>' +
      '<td><span class="hex-chip" data-copy="' + esc(c.offsetHex) + '" title="Click to copy">' + esc(c.offsetHex) + '</span></td>' +
      '<td><span class="type-text">' + esc(c.type) + '</span></td>' +
      '<td><span class="text-secondary">' + esc(c.className) + '</span></td>' +
      '<td><span class="text-secondary">' + esc(c.desc) + '</span></td>' +
      '<td>' + copyBtn(c.offsetHex, 'Copy ' + c.name + ' offset') + '</td></tr>').join('')
      : '<tr class="empty-row"><td colspan="7">No core offsets match the current filter.</td></tr>';

    function patchRow(p) {
      const hasScan = p.scanAob && !String(p.scanAob).includes('N/A') && !String(p.scanAob).includes('Error');
      const scanCls = hasScan ? 'aob-chip aob-scan-chip' : 'text-muted';
      const scanTitle = 'Click to copy full scan AOB' + (p.scanByteCount ? ' (' + p.scanByteCount + ' Bytes)' : '');
      return '<tr' + (p.rvaOnly ? ' class="rva-only-row"' : '') + '>' +
        '<td><strong>' + esc(p.name) + '</strong><br><small class="text-muted">' + esc(p.desc) + '</small></td>' +
        '<td><span class="rva-chip" data-copy="' + esc(p.offsetHex) + '" title="Click to copy RVA">' + esc(p.offsetHex) + '</span></td>' +
        '<td><span class="text-secondary" title="' + esc(p.className) + '">' + esc(cleanClassName(p.className)) + '</span></td>' +
        '<td><span class="' + scanCls + '"' + (hasScan ? ' data-copy="' + esc(p.scanAob) + '" title="' + esc(scanTitle) + '"' : '') + '>' + esc(p.scanAob || 'N/A') + '</span></td>' +
        '<td>' + (p.replaceAob ? '<span class="aob-chip" data-copy="' + esc(p.replaceAob) + '" title="Click to copy replace AOB">' + esc(p.replaceAob) + '</span>' : '<span class="text-muted">RVA Only</span>') + '</td>' +
        '<td><span class="text-secondary" title="' + esc(p.fieldOrMethod) + '">' + esc(String(p.fieldOrMethod).length > 60 ? String(p.fieldOrMethod).slice(0, 57) + '...' : p.fieldOrMethod) + '</span></td>' +
        '<td>' + copyBtn(p.offsetHex, 'Copy ' + p.name + ' RVA') + (p.replaceAob ? ' ' + copyBtn(p.replaceAob, 'Copy replace AOB') : '') + '</td></tr>';
    }
    function sortPatches(list) {
      return list.slice().sort((a, b) => (a.rvaOnly && !b.rvaOnly) ? 1 : ((!a.rvaOnly && b.rvaOnly) ? -1 : 0));
    }
    const bypass = result.patches.filter(p => p.category === 'Anti-Detect');
    const normal = result.patches.filter(p => p.category !== 'Anti-Detect');
    const prow = sortPatches(normal).filter(p => matchesFilter([p.name, p.desc, p.className, p.offsetHex, p.fieldOrMethod]));
    el.patchesTbody.innerHTML = prow.length ? prow.map(patchRow).join('')
      : '<tr class="empty-row"><td colspan="7">No patch methods extracted yet.</td></tr>';
    const byrow = sortPatches(bypass).filter(p => matchesFilter([p.name, p.desc, p.className, p.offsetHex, p.fieldOrMethod]));
    el.bypassTbody.innerHTML = byrow.length ? byrow.map(patchRow).join('')
      : '<tr class="empty-row"><td colspan="7">No bypass methods found in this dump.cs.</td></tr>';

    if (el.badgeBones) el.badgeBones.textContent = result.bones.length;
    if (el.badgeCore) el.badgeCore.textContent = result.coreOffsets.length;
    if (el.badgePatches) el.badgePatches.textContent = normal.length;
    if (el.badgeBypass) el.badgeBypass.textContent = bypass.length;
    if (el.headerArch) el.headerArch.textContent = result.is64Bit ? '64-BIT (ARM64)' : '32-BIT (ARMV7)';
    if (el.headerItems) el.headerItems.textContent = result.allEntries.length;
    if (el.statusDot) el.statusDot.className = 'status-indicator-dot online';
    if (el.footerStatusText) {
      el.footerStatusText.textContent = 'Extracted ' + result.allEntries.length + ' items (' + result.bones.length +
        ' bones, ' + normal.length + ' patches, ' + bypass.length + ' bypasses) in ' +
        result.elapsedSeconds.toFixed(2) + 's • ' + result.detectedArch;
    }
  }

  /* ---------------- code generation ---------------- */
  function sanitizedName(n) { return String(n).replace(/[\s()]/g, '_'); }
  function generateCode() {
    const r = state.parsedResult;
    if (!el.codeOutput) return;
    if (!r) { el.codeOutput.textContent = '// Load a dump.cs file to preview generated code...'; return; }
    const ptr = r.is64Bit ? 'uint64_t' : 'uint32_t';
    const csPtr = r.is64Bit ? 'ulong' : 'uint';
    let out = '';
    if (state.activeLang === 'cpp') {
      out += '#pragma once\n#include <cstdint>\n\n';
      out += '// ============================================================================\n';
      out += '// Free Fire ' + r.detectedArch + ' Offsets\n';
      out += '// Generated: ' + new Date().toISOString() + '\n';
      out += '// Generated via FireHawk Panels - Bones Offset Finder Web Tool\n';
      out += '// ============================================================================\n\n';
      out += 'namespace Offsets {\n';
      r.coreOffsets.forEach(c => {
        out += '    constexpr ' + ptr + ' ' + sanitizedName(c.name).padEnd(28) + ' = ' + c.offsetHex + '; // ' + (c.desc || c.type) + '\n';
      });
      out += '\n    // Function RVAs (with Scan AOB & Replace Patch AOB)\n';
      r.patches.forEach(p => {
        out += '    constexpr ' + ptr + ' ' + ('RVA_' + sanitizedName(p.name)).padEnd(28) + ' = ' + p.offsetHex + '; // Scan: ' + (p.scanAob || 'N/A') + ' | Replace: ' + (p.replaceAob || 'RVA Only') + '\n';
      });
      out += '}\n\n';
      out += '// Player Bones\n';
      out += 'enum class Bones : ' + ptr + ' {\n';
      r.bones.forEach(b => { out += '    ' + sanitizedName(b.name).padEnd(28) + ' = ' + b.offsetHex + ', // ' + (b.desc || '') + '\n'; });
      out += '};\n';
    } else if (state.activeLang === 'cs') {
      out += 'using System;\n\nnamespace FireHawk.Offsets\n{\n';
      out += '    // ' + r.detectedArch + ' Architecture\n';
      out += '    // Generated via FireHawk Panels - Bones Offset Finder Web Tool\n';
      out += '    public enum Bones : ' + csPtr + '\n    {\n';
      r.bones.forEach(b => { out += '        ' + sanitizedName(b.name).padEnd(24) + ' = ' + b.offsetHex + ', // ' + (b.desc || b.type) + '\n'; });
      out += '    }\n\n    public static class GameOffsets\n    {\n';
      r.coreOffsets.forEach(c => { out += '        public const ' + csPtr + ' ' + sanitizedName(c.name).padEnd(24) + ' = ' + c.offsetHex + '; // ' + c.desc + '\n'; });
      out += '\n        // Function RVAs (with Scan AOB & Replace Patch AOB)\n';
      r.patches.forEach(p => { out += '        public const ' + csPtr + ' ' + ('RVA_' + sanitizedName(p.name)).padEnd(24) + ' = ' + p.offsetHex + '; // Scan: ' + (p.scanAob || 'N/A') + ' | Replace: ' + (p.replaceAob || 'RVA Only') + '\n'; });
      out += '    }\n}\n';
    } else if (state.activeLang === 'json') {
      out = JSON.stringify({
        generator: 'FireHawk Panels Bones & Offset Finder',
        architecture: r.detectedArch, is64Bit: r.is64Bit, timestamp: new Date().toISOString(),
        bones: r.bones.map(b => ({ name: b.name, offset: b.offsetHex, type: b.type, desc: b.desc })),
        coreOffsets: r.coreOffsets.map(c => ({ name: c.name, offset: c.offsetHex, category: c.category, desc: c.desc })),
        patches: r.patches.map(p => ({ name: p.name, rva: p.offsetHex, scanAob: p.scanAob, replaceAob: p.replaceAob }))
      }, null, 2);
    } else if (state.activeLang === 'gg') {
      out += '-- FireHawk Panels - GameGuardian Memory Patch Script\n';
      out += '-- Generated via FireHawk Panels - Bones Offset Finder Web Tool\n';
      out += '-- Architecture: ' + r.detectedArch + '\n\n';
      out += 'gg.clearResults()\n\n';
      r.patches.forEach(p => {
        if (p.scanAob && !String(p.scanAob).includes('N/A')) {
          out += '-- Patch: ' + p.name + ' (' + p.desc + ')\n';
          out += 'gg.searchNumber("h ' + p.scanAob + '", gg.TYPE_BYTE)\n';
          out += 'if gg.getResultCount() > 0 then\n';
          out += '    local results = gg.getResults(1)\n';
          out += '    gg.editAll("h ' + p.replaceAob + '", gg.TYPE_BYTE)\n';
          out += '    gg.toast("' + p.name + ' Patched!")\n';
          out += 'end\n';
          out += 'gg.clearResults()\n\n';
        }
      });
    } else if (state.activeLang === 'frida') {
      out += '// FireHawk Panels - Frida Memory Hook Script\n';
      out += '// Generated via FireHawk Panels - Bones Offset Finder Web Tool\n';
      out += '// Target: ' + r.detectedArch + '\n\n';
      out += 'const il2cpp = Process.findModuleByName("libil2cpp.so");\n';
      out += 'if (il2cpp) {\n';
      out += '    console.log("[+] libil2cpp base: " + il2cpp.base);\n\n';
      r.patches.forEach(p => {
        out += '    // Hook ' + p.name + ' (' + p.desc + ') @ RVA ' + p.offsetHex + '\n';
        if (!p.replaceAob) { out += '    // (RVA only - no replace bytes)\n\n'; return; }
        const nbytes = p.replaceAob.trim().split(/\s+/).length;
        out += '    Memory.protect(il2cpp.base.add(' + p.offsetHex + '), ' + nbytes + ", 'rwx');\n";
        out += '    il2cpp.base.add(' + p.offsetHex + ').writeByteArray([' + p.replaceAob.split(' ').map(b => '0x' + b).join(', ') + ']);\n';
        out += '    console.log("[+] Patched ' + p.name + '");\n\n';
      });
      out += '}\n';
    }
    el.codeOutput.textContent = out;
  }

  const LANG_FILES = { cpp: 'Offsets.h', cs: 'Offsets.cs', json: 'offsets.json', gg: 'patch_script.lua', frida: 'hook.js' };
  let saveFallbackEl = null;
  function showSaveFallback(filename, text) {
    if (!saveFallbackEl) {
      saveFallbackEl = document.createElement('div');
      saveFallbackEl.id = 'fhSaveFallback';
      saveFallbackEl.setAttribute('style', 'position:fixed;inset:0;background:rgba(0,0,0,.72);z-index:99999;display:flex;align-items:center;justify-content:center;padding:16px;');
      saveFallbackEl.innerHTML =
        '<div style="background:#0b1220;border:1px solid #2c2c32;border-radius:12px;max-width:680px;width:100%;padding:18px;color:#f4f4f5;font-family:system-ui,sans-serif;">' +
        '<div style="font-size:17px;font-weight:700;margin-bottom:8px;">Save <span class="fh-sf-name"></span></div>' +
        '<p style="font-size:13px;line-height:1.5;color:#9d9da8;margin:0 0 10px;">Direct download is blocked inside this preview, so nothing was saved. Your file is ready below: tap <b>Copy Text</b>, paste it into Notepad / any text editor, and Save As <b class="fh-sf-name"></b>. Or tap Download Again.</p>' +
        '<textarea class="fh-sf-text" readonly style="width:100%;height:42vh;background:#0a0a0c;color:#f4f4f5;border:1px solid #2c2c32;border-radius:8px;padding:10px;font-family:Consolas,monospace;font-size:12px;box-sizing:border-box;"></textarea>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;">' +
        '<button class="fh-sf-copy" style="background:#dc2626;color:#fff;border:0;border-radius:8px;padding:9px 16px;font-weight:600;cursor:pointer;">📋 Copy Text</button>' +
        '<button class="fh-sf-retry" style="background:#17171b;color:#f4f4f5;border:1px solid #3f3f46;border-radius:8px;padding:9px 16px;font-weight:600;cursor:pointer;">⬇ Download Again</button>' +
        '<button class="fh-sf-close" style="background:transparent;color:#9d9da8;border:1px solid #3f3f46;border-radius:8px;padding:9px 16px;font-weight:600;cursor:pointer;">Close</button>' +
        '</div></div>';
      document.body.appendChild(saveFallbackEl);
      const q = s => saveFallbackEl.querySelector(s);
      q('.fh-sf-close').addEventListener('click', () => { saveFallbackEl.style.display = 'none'; });
      saveFallbackEl.addEventListener('click', e => { if (e.target === saveFallbackEl) saveFallbackEl.style.display = 'none'; });
      q('.fh-sf-copy').addEventListener('click', async () => {
        const ta = q('.fh-sf-text');
        let ok = false;
        try { await navigator.clipboard.writeText(ta.value); ok = true; }
        catch (e) { try { ta.focus(); ta.select(); ok = document.execCommand('copy'); } catch (e2) {} }
        if (!ok) { try { ta.focus(); ta.select(); } catch (e) {} }
        toast(ok ? 'Copied — paste into Notepad and Save As ' + (state._lastDl ? state._lastDl.filename : 'Offsets.txt') : 'Text selected — press Ctrl+C to copy');
      });
      q('.fh-sf-retry').addEventListener('click', () => {
        if (state._lastDl) downloadText(state._lastDl.filename, state._lastDl.text);
      });
    }
    saveFallbackEl.querySelectorAll('.fh-sf-name').forEach(n => { n.textContent = filename; });
    const ta = saveFallbackEl.querySelector('.fh-sf-text');
    ta.value = text;
    saveFallbackEl.style.display = 'flex';
    try { ta.focus(); ta.select(); } catch (e) {}
  }
  function downloadText(filename, text) {
    state._lastDl = { filename, text };
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    // Revoke late: revoking immediately after click() cancels the
    // download in some browsers before it has started.
    setTimeout(() => { try { a.remove(); } catch (e) {} URL.revokeObjectURL(url); }, 10000);
    // Inside an embedded preview iframe the click above is often
    // silently blocked (sandbox without allow-downloads) and no
    // file is saved, yet no error is raised. In any frame context,
    // also hand over the text to copy/save as a guaranteed fallback.
    let inFrame = false;
    try { inFrame = window.self !== window.top; } catch (e) { inFrame = true; }
    if (inFrame) showSaveFallback(filename, text);
    else toast('Downloaded ' + filename);
  }
  function exportTxt() {
    const r = state.parsedResult;
    if (!r) { toast('Analyze a dump first!'); return; }
    let s = 'FireHawk Panels - Bones & Offset Finder\n';
    s += 'Architecture: ' + r.detectedArch + ' | Generated: ' + new Date().toISOString() + '\n\n';
    s += '[1] PLAYER BONES\n';
    r.bones.forEach(b => { s += b.name.padEnd(24) + ' ' + b.offsetHex + ' (' + b.offsetDec + ') // ' + b.desc + '\n'; });
    s += '\n[2] CORE OFFSETS\n';
    let lastCat = '';
    r.coreOffsets.forEach(c => {
      if (c.category !== lastCat) { s += '\n-- ' + c.category + ' --\n'; lastCat = c.category; }
      s += c.name.padEnd(28) + ' ' + c.offsetHex + ' (' + c.offsetDec + ') [' + c.type + '] ' + cleanClassName(c.className) + ' // ' + c.desc + '\n';
    });
    s += '\n[3] PATCHES\n';
    r.patches.filter(p => p.category !== 'Anti-Detect').forEach(p => {
      s += p.name + ' | RVA ' + p.offsetHex + ' | ' + cleanClassName(p.className) + '\n  Scan:    ' + (p.scanAob || 'N/A') + '\n  Replace: ' + (p.replaceAob || 'RVA Only') + '\n';
    });
    s += '\n[4] ANTI-DETECT BYPASS\n';
    r.patches.filter(p => p.category === 'Anti-Detect').forEach(p => {
      s += p.name + ' | RVA ' + p.offsetHex + ' | ' + cleanClassName(p.className) + '\n  Scan:    ' + (p.scanAob || 'N/A') + '\n  Replace: ' + (p.replaceAob || 'RVA Only') + '\n';
    });
    s += '\n[5] UNITY ENGINE LAYOUTS\n';
    s += 'NodeToTransform      0x10\n';
    s += 'TransformToHierarchy ' + (r.is64Bit ? '0x38' : '0x20') + '\n';
    s += 'TransformToIndex     ' + (r.is64Bit ? '0x40' : '0x24') + '\n';
    s += 'StaticClass          ' + (r.is64Bit ? '0xB8' : '0x5C') + '\n';
    downloadText('Offsets.txt', s);
  }

  /* ---------------- live search ---------------- */
  let searchBusy = false;
  let searchScanInFlight = false;
  async function runSearch() {
    const q = (el.customSearchQuery && el.customSearchQuery.value || '').trim();
    if (!q) {
      el.searchTbody.innerHTML = '<tr class="empty-row"><td colspan="6">Type any query above to search through the loaded <code>dump.cs</code> file.</td></tr>';
      return;
    }
    if (!state.dumpFile && !state.parsedResult) { toast('Please load dump.cs before searching!'); return; }
    const ql = q.toLowerCase(); const cap = 80;
    const results = []; const seen = new Set();
    function push(item) {
      const key = (item.offsetHex + '_' + item.name).toLowerCase();
      if (seen.has(key)) return;
      seen.add(key); results.push(item);
    }
    if (state.parsedResult && state.parsedResult.allEntries) {
      for (const e of state.parsedResult.allEntries) {
        if (results.length >= cap) break;
        if ((e.name && e.name.toLowerCase().includes(ql)) || (e.desc && e.desc.toLowerCase().includes(ql)) ||
            (e.className && e.className.toLowerCase().includes(ql)) || (e.category && e.category.toLowerCase().includes(ql))) {
          push({ name: e.name, offsetHex: e.offsetHex, type: e.type || 'Offset', className: e.className || 'Engine / Global', rawSig: e.desc || e.fieldOrMethod || e.name });
        }
      }
    }
    // On-demand scan of the dump text (no persistent search index is kept,
    // which keeps memory bounded for large dumps). The text is loaded from
    // the File object when the cache was released after analysis.
    if (results.length < cap && state.dumpFile && !searchScanInFlight) {
      searchScanInFlight = true;
      try {
        let dlText = state.dumpTextCache;
        if (!dlText) { try { dlText = await state.dumpFile.text(); } catch (e) { dlText = null; } }
        if (dlText) {
          let curClass = 'Unknown', lastRva = '';
          const rvaRe = /RVA:\s*(0x[0-9A-Fa-f]+)/, offRe = /\/\/\s*(0x[0-9A-Fa-f]+)/;
          let pos = 0; const len = dlText.length;
          while (pos < len && results.length < cap) {
            let nl = dlText.indexOf('\n', pos);
            if (nl < 0) nl = len;
            const t = dlText.slice(pos, nl).trim();
            pos = nl + 1;
            if ((t.startsWith('public class ') || t.startsWith('internal class ') || t.startsWith('public static class ')) && !t.startsWith('//')) {
              curClass = t.split('{')[0].trim();
            }
            if (t.includes('RVA:')) { const m = t.match(rvaRe); if (m) lastRva = m[1]; }
            if (t.toLowerCase().includes(ql) && !t.startsWith('//')) {
              const om = t.match(offRe);
              const off = om ? om[1] : lastRva;
              if (off) {
                const nm = t.length > 50 ? t.slice(0, 47) + '...' : t;
                push({ name: nm, offsetHex: off, type: t.includes('(') ? 'Method' : 'Field', className: curClass, rawSig: t });
              }
            }
          }
        }
      } finally {
        searchScanInFlight = false;
      }
    }
    el.searchTbody.innerHTML = results.length ? results.map(x =>
      '<tr><td><strong>' + esc(x.name) + '</strong></td>' +
      '<td><span class="hex-chip" data-copy="' + esc(x.offsetHex) + '" title="Click to copy">' + esc(x.offsetHex) + '</span></td>' +
      '<td><span class="type-text">' + esc(x.type) + '</span></td>' +
      '<td><span class="text-secondary">' + esc(x.className) + '</span></td>' +
      '<td><span class="text-secondary" title="' + esc(x.rawSig) + '">' + esc(String(x.rawSig).length > 80 ? String(x.rawSig).slice(0, 77) + '...' : x.rawSig) + '</span></td>' +
      '<td>' + copyBtn(x.offsetHex, 'Copy offset') + '</td></tr>').join('')
      : '<tr class="empty-row"><td colspan="6">No occurrences of "' + esc(q) + '" found in dump or extracted tables</td></tr>';
  }

  /* ---------------- analyze flow ---------------- */
  async function analyze() {
    if (state.dumpReading) { toast('Dump is still being read into memory, please wait...'); return; }
    if (!state.dumpFile) { if (el.fileDumpInput) el.fileDumpInput.click(); return; }
    // Free the previous result/index before any large allocation (such as
    // re-reading the dump text) so memory stays bounded across analyzes.
    state.parsedResult = null; state.searchIndex = [];
    const mode = el.versionSelect ? el.versionSelect.value : 'auto';
    if (!state.dumpTextCache) {
      try { state.dumpTextCache = await state.dumpFile.text(); }
      catch (e) { toast('Failed to read dump.cs: ' + e.message); return; }
    }
    if (mode === 'auto' && !state.soElf) {
      const probe = /\/\/ RVA:[^\n]*VA:\s*0x[0-9A-Fa-f]+/.test(state.dumpTextCache.slice(0, 200000));
      if (!probe) { toast('Could not auto-detect architecture — select it manually above.'); return; }
    }
    setProgress(15, 'Parsing dump.cs structure...');
    // Free the previous result/index before allocating the new parse so
    // re-analyzing a second large dump does not spike memory.
    state.parsedResult = null; state.searchIndex = [];
    try {
      const result = await parseDump(state.dumpTextCache, mode, state.soElf, state.unityElf);
      state.parsedResult = result;
      state.searchIndex = result.searchIndex || [];
      // Release the ~170MB dump text now that parsing is done; a later
      // re-analyze re-reads it from state.dumpFile on demand. This keeps
      // loading a second large dump from spiking memory.
      state.dumpTextCache = null;
      setProgress(100, 'Done.');
      render(result);
      generateCode();
      setTimeout(hideProgress, 600);
      toast('Extracted ' + result.allEntries.length + ' items');
    } catch (e) {
      hideProgress();
      toast('Error: ' + e.message);
      if (el.footerStatusText) el.footerStatusText.textContent = 'Error: ' + e.message;
    }
  }

  /* ---------------- file loading ---------------- */
  function handleDumpFile(file) {
    if (!file) return;
    state.dumpFile = file; state.dumpTextCache = null; state.dumpReading = true; state.parsedResult = null; state.searchIndex = [];
    const mb = (file.size / 1048576).toFixed(1);
    if (el.dumpTitle) el.dumpTitle.textContent = file.name;
    if (el.dumpDesc) el.dumpDesc.textContent = mb + ' MB • Reading into memory (0%)...';
    if (el.dumpBadge) { el.dumpBadge.className = 'badge badge-reading'; el.dumpBadge.textContent = 'READING...'; }
    if (el.dropDump) el.dropDump.classList.add('loaded');
    const reader = new FileReader();
    reader.onprogress = ev => {
      if (ev.lengthComputable && el.dumpDesc) {
        el.dumpDesc.textContent = mb + ' MB • Reading into memory (' + Math.round(100 * ev.loaded / ev.total) + '%)...';
      }
    };
    reader.onload = () => {
      state.dumpTextCache = reader.result; state.dumpReading = false;
      if (el.dumpDesc) el.dumpDesc.textContent = mb + ' MB • Ready — click ANALYZE';
      if (el.dumpBadge) { el.dumpBadge.className = 'badge badge-loaded'; el.dumpBadge.textContent = 'LOADED'; }
      toast('Reading ' + file.name + ' (' + mb + ' MB)... done');
    };
    reader.onerror = () => { state.dumpReading = false; toast('Failed to read dump file'); };
    reader.readAsText(file);
  }
  async function handleSoFile(file) {
    if (!file) return;
    state.soFile = file;
    const mb = (file.size / 1048576).toFixed(1);
    try {
      state.soElf = await parseElf(file);
      if (el.soTitle) el.soTitle.textContent = file.name;
      if (el.soDesc) el.soDesc.textContent = mb + ' MB • ' + (state.soElf.is64 ? '64-BIT' : '32-BIT') + ' ELF • Ready';
      if (el.soBadge) { el.soBadge.className = 'badge badge-loaded'; el.soBadge.textContent = 'LOADED'; }
      if (el.dropSo) el.dropSo.classList.add('loaded');
      toast('libil2cpp.so loaded (' + (state.soElf.is64 ? 'ARM64' : 'ARMv7') + ')');
      // If a dump was already analyzed, re-run at once so the
      // .so-derived offsets (InitBase family, Clothes, Scan AOBs) appear.
      if (state.dumpFile && state.parsedResult) analyze();
    } catch (e) {
      state.soElf = null;
      if (el.soTitle) el.soTitle.textContent = file.name;
      if (el.soDesc) el.soDesc.textContent = 'ELF Parse Error: ' + e.message;
      if (el.soBadge) { el.soBadge.className = 'badge badge-optional'; el.soBadge.textContent = 'OPTIONAL'; }
      if (el.dropSo) el.dropSo.classList.remove('loaded');
      toast('Failed to parse libil2cpp.so: ' + e.message);
    }
  }



  function openVmPopup() {
    if (el.vmPopup) { el.vmPopup.hidden = false; document.body.classList.add('vm-open'); }
  }
  function closeVmPopup() {
    if (el.vmPopup) { el.vmPopup.hidden = true; document.body.classList.remove('vm-open'); }
  }
  async function handleVmFile(file) {
    if (!file) return;
    state.unityFile = file;
    const mb = (file.size / 1048576).toFixed(1);
    if (el.vmStatus) el.vmStatus.textContent = 'Reading ' + file.name + '...';
    if (el.vmResults) el.vmResults.hidden = true;
    if (el.vmDrop) el.vmDrop.classList.remove('loaded');
    if (el.vmDropTitle) el.vmDropTitle.textContent = 'Drop libunity.so here';
    if (el.vmDropDesc) el.vmDropDesc.textContent = 'or click to browse';
    try {
      const elf = await parseElf(file);
      state.unityElf = elf;
      if (el.vmDropTitle) el.vmDropTitle.textContent = file.name;
      if (el.vmDropDesc) el.vmDropDesc.textContent = mb + ' MB \u2022 ' + (elf.is64 ? '64-BIT' : '32-BIT') + ' \u2022 ' + (elf.is64 ? 'ARM64' : 'ARMv7') + ' \u2022 click to change';
      if (el.vmDrop) el.vmDrop.classList.add('loaded');
      if (el.vmStatus) el.vmStatus.textContent = 'Decoding Projection Matrix & ViewMatrix...';
      const bytes = new Uint8Array(await file.arrayBuffer());
      const dbg = [];
      const dec = decodeUnityCamera(bytes, elf.segments, elf.is64, dbg);
      if (!dec) {
        if (el.vmStatus) el.vmStatus.textContent = 'Not found \u2014 is libunity.so par chain match nahi hui.';
        console.warn('Unity decode debug:\n' + dbg.join('\n'));
        toast('Projection/ViewMatrix not found in this libunity.so');
        return;
      }
      if (el.vmProj) el.vmProj.textContent = decToHex(dec.proj);
      if (el.vmView) el.vmView.textContent = decToHex(dec.view);
      if (el.vmResults) el.vmResults.hidden = false;
      if (el.vmStatus) el.vmStatus.textContent = 'Done \u2014 helper a1+0x' + dec.x.toString(16).toUpperCase() + ' libunity.so se decode hua.' + (state.parsedResult ? ' Core Offsets mein bhi add ho gaya.' : '');
      toast('Projection ' + decToHex(dec.proj) + ' \u2022 ViewMatrix ' + decToHex(dec.view));
      // If a dump was already analyzed, refresh so the offsets also
      // appear in Core Offsets / exports (popup works without a dump too).
      if (state.dumpFile && state.parsedResult) analyze();
    } catch (e) {
      state.unityElf = null;
      if (el.vmStatus) el.vmStatus.textContent = 'Error: ' + e.message;
      toast('Failed to parse libunity.so: ' + e.message);
    }
  }
  function parseCalcNum(s) {
    if (s == null) return NaN;
    s = String(s).trim();
    while (/^0x0x/i.test(s)) s = s.slice(2);
    if (!s) return NaN;
    if (/^0x[0-9a-fA-F]+$/.test(s)) return parseInt(s, 16);
    if (/^[0-9a-fA-F]+$/.test(s) && /[a-fA-F]/.test(s)) return parseInt(s, 16);
    if (/^-?\d+$/.test(s)) return parseInt(s, 10);
    return NaN;
  }
  function updateCalc() {
    if (!el.calcResult) return;
    [el.calcX, el.calcY, el.calcZ].forEach(inp => {
      if (!inp) return;
      let v = inp.value.trim();
      while (/^0x0x/i.test(v)) v = v.slice(2);
      if (v !== inp.value) inp.value = v;
    });
    const X = parseCalcNum(el.calcX && el.calcX.value);
    const Y = parseCalcNum(el.calcY && el.calcY.value);
    const Z = parseCalcNum(el.calcZ && el.calcZ.value);
    if (isNaN(X) || isNaN(Y) || isNaN(Z)) { el.calcResult.textContent = '\u2014'; return; }
    const r = X + Math.trunc((Y - Z) / 2);
    el.calcResult.textContent = decToHex(r) + ' (' + r + ')';
  }
  function wireUnityPopup() {
    if (el.btnViewMatrix) el.btnViewMatrix.addEventListener('click', openVmPopup);
    if (el.vmClose) el.vmClose.addEventListener('click', closeVmPopup);
    if (el.vmPopup) el.vmPopup.addEventListener('click', e => { if (e.target === el.vmPopup) closeVmPopup(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') closeVmPopup(); });
    if (el.vmDrop && el.vmFileInput) {
      el.vmDrop.addEventListener('click', e => { if (e.target !== el.vmFileInput) { el.vmFileInput.value = ''; el.vmFileInput.click(); } });
      el.vmFileInput.addEventListener('click', e => { el.vmFileInput.value = ''; e.stopPropagation(); });
      el.vmFileInput.addEventListener('change', () => { if (el.vmFileInput.files && el.vmFileInput.files[0]) handleVmFile(el.vmFileInput.files[0]); });
      el.vmDrop.addEventListener('dragover', e => { e.preventDefault(); el.vmDrop.classList.add('drag-over'); });
      el.vmDrop.addEventListener('dragleave', () => el.vmDrop.classList.remove('drag-over'));
      el.vmDrop.addEventListener('drop', e => { e.preventDefault(); el.vmDrop.classList.remove('drag-over'); if (e.dataTransfer.files && e.dataTransfer.files[0]) handleVmFile(e.dataTransfer.files[0]); });
    }
    if (el.vmCopyProj) el.vmCopyProj.addEventListener('click', () => { if (el.vmProj) copyText(el.vmProj.textContent.trim(), 'Projection Matrix copied'); });
    if (el.vmCopyView) el.vmCopyView.addEventListener('click', () => { if (el.vmView) copyText(el.vmView.textContent.trim(), 'ViewMatrix copied'); });
    if (el.calcCopy) el.calcCopy.addEventListener('click', () => {
      if (!el.calcResult) return;
      const hex = (el.calcResult.textContent || '').trim().split(' ')[0];
      if (hex && hex !== '\u2014') copyText(hex, 'Result copied');
    });
    [el.calcX, el.calcY, el.calcZ].forEach(inp => {
      if (!inp) return;
      inp.addEventListener('input', updateCalc);
      inp.addEventListener('focus', () => { if (inp.value === '0x') { try { inp.setSelectionRange(2, 2); } catch (e) {} } });
      inp.addEventListener('blur', () => { if (!inp.value.trim()) { inp.value = '0x'; updateCalc(); } });
    });
    updateCalc();
  }

  /* ---------------- wiring ---------------- */
  function wireDropzones() {
    function bind(card, input, handler) {
      if (!card || !input) return;
      card.addEventListener('click', e => { if (e.target !== input) { input.value = ''; input.click(); } });
      card.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
      input.addEventListener('click', e => { input.value = ''; e.stopPropagation(); });
      input.addEventListener('change', () => { if (input.files && input.files[0]) handler(input.files[0]); });
      card.addEventListener('dragover', e => { e.preventDefault(); card.classList.add('drag-over'); });
      card.addEventListener('dragleave', () => card.classList.remove('drag-over'));
      card.addEventListener('drop', e => {
        e.preventDefault(); card.classList.remove('drag-over');
        if (e.dataTransfer.files && e.dataTransfer.files[0]) handler(e.dataTransfer.files[0]);
      });
    }
    bind(el.dropDump, el.fileDumpInput, handleDumpFile);
    bind(el.dropSo, el.fileSoInput, handleSoFile);
    window.addEventListener('dragover', e => e.preventDefault());
    window.addEventListener('drop', e => {
      e.preventDefault();
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        for (const f of e.dataTransfer.files) {
          const lowerName = f.name.toLowerCase();
          if (lowerName.includes('unity') && lowerName.endsWith('.so')) { openVmPopup(); handleVmFile(f); }
          else if (lowerName.endsWith('.so')) handleSoFile(f);
          else if (lowerName.endsWith('.cs') || lowerName.endsWith('.txt')) handleDumpFile(f);
        }
      }
    });
  }

  function wireScanLength() {
    const pills = document.querySelectorAll('.pill-btn[data-bytes]');
    let debounce = null;
    function scheduleReanalyze() {
      if (!state.dumpFile || !state.parsedResult) return;
      clearTimeout(debounce);
      debounce = setTimeout(analyze, 400);
    }
    function syncPills() {
      const v = String(getScanLength());
      pills.forEach(p => p.classList.toggle('active', p.getAttribute('data-bytes') === v));
    }
    pills.forEach(p => p.addEventListener('click', () => {
      const v = p.getAttribute('data-bytes');
      if (el.scanLengthSelect) el.scanLengthSelect.value = v;
      if (el.customByteInput) el.customByteInput.value = v;
      syncPills(); scheduleReanalyze();
    }));
    if (el.scanLengthSelect) el.scanLengthSelect.addEventListener('change', () => {
      if (el.scanLengthSelect.value !== 'custom' && el.customByteInput) el.customByteInput.value = el.scanLengthSelect.value;
      syncPills(); scheduleReanalyze(); generateCode();
    });
    if (el.customByteInput) el.customByteInput.addEventListener('change', () => {
      if (el.scanLengthSelect) el.scanLengthSelect.value = 'custom';
      syncPills(); scheduleReanalyze();
    });
    syncPills();
  }

  function wireTabsLangs() {
    document.querySelectorAll('.tab-btn[data-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.getAttribute('data-tab');
        document.querySelectorAll('.tab-btn[data-tab]').forEach(b => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === state.activeTab));
      });
    });
    document.querySelectorAll('.btn-lang[data-lang]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.activeLang = btn.getAttribute('data-lang');
        document.querySelectorAll('.btn-lang[data-lang]').forEach(b => b.classList.toggle('active', b === btn));
        generateCode();
      });
    });
  }

  function wirePopup() {
    const popup = $('dumperPopup');
    if (!popup) return;
    if (storeGet('fh_dumper_popup_never') === 'true') return;
    popup.style.display = 'block';
    function hide(setNever) {
      if (setNever) storeSet('fh_dumper_popup_never', 'true');
      popup.classList.add('dumper-popup-hiding');
      setTimeout(() => { popup.style.display = 'none'; popup.classList.remove('dumper-popup-hiding'); }, 240);
    }
    const c = $('dumperPopupClose'), d = $('dumperPopupDismiss'), n = $('dumperPopupNever'), dl = $('dumperPopupDownload');
    if (c) c.addEventListener('click', () => hide(true));
    if (d) d.addEventListener('click', () => hide(false));
    if (n) n.addEventListener('click', () => hide(true));
    if (dl) dl.addEventListener('click', () => hide(true));
  }

  function init() {
    generateCode();
    wireDropzones();
    wireUnityPopup();
    wireScanLength();
    wireTabsLangs();
    wirePopup();
    if (el.btnAnalyze) el.btnAnalyze.addEventListener('click', analyze);
    if (el.filterInput) el.filterInput.addEventListener('input', () => {
      state.filterQuery = el.filterInput.value.trim();
      if (state.parsedResult) render(state.parsedResult);
    });
    if (el.customSearchQuery) {
      el.customSearchQuery.addEventListener('input', () => {
        if (searchBusy) return;
        searchBusy = true;
        requestAnimationFrame(() => { runSearch(); searchBusy = false; });
      });
      el.customSearchQuery.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); runSearch(); } });
    }
    if (el.btnRunSearch) el.btnRunSearch.addEventListener('click', runSearch);
    if (el.btnCopyGenerated) el.btnCopyGenerated.addEventListener('click', () => copyText(el.codeOutput ? el.codeOutput.textContent : '', 'Copied code'));
    if (el.btnDownloadGenerated) el.btnDownloadGenerated.addEventListener('click', () => {
      if (!state.parsedResult) { toast('Analyze a dump first!'); return; }
      downloadText(LANG_FILES[state.activeLang] || 'offsets.txt', el.codeOutput.textContent);
    });
    if (el.btnQuickSaveTxt) el.btnQuickSaveTxt.addEventListener('click', exportTxt);
    document.addEventListener('click', e => {
      const t = e.target.closest ? e.target.closest('[data-copy]') : null;
      if (t) copyText(t.getAttribute('data-copy'), 'Copied');
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
