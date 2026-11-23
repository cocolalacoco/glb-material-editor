/* GLB 材质编辑器 —— 纯前端，离线运行
 * 核心思路：直接改写 GLB 容器里的 JSON chunk，BIN chunk（几何/贴图）保持字节级不变。
 */

(function () {
  'use strict';

  var SPEC_GLOSS = 'KHR_materials_pbrSpecularGlossiness';
  var JSON_TYPE = 0x4E4F534A; // 'JSON'
  var BIN_TYPE = 0x004E4942;  // 'BIN\0'

  var state = {
    json: null,
    chunks: [],          // [{ type, data:Uint8Array }] 原始数据块
    rawBuffer: null,
    fileName: '',
    modelRoot: null,
    matMap: {},          // 材质名 -> three 材质数组
    bbObjs: [],          // Billboard 预览目标 [{ obj, origQ }]
    bbPreview: false,    // 预览开关
    scene: null, camera: null, renderer: null, controls: null
  };

  var $ = function (id) { return document.getElementById(id); };

  /* ---------------- GLB 解析 / 打包 ---------------- */
  function parseGLB(buffer) {
    var dv = new DataView(buffer);
    if (dv.getUint32(0, true) !== 0x46546C67) throw new Error('不是有效的 GLB 文件（magic 不符）');
    var version = dv.getUint32(4, true);
    if (version !== 2) throw new Error('仅支持 glTF 2.0，当前版本 ' + version);
    var total = dv.getUint32(8, true);
    var chunks = [];
    var off = 12;
    var json = null;
    while (off + 8 <= Math.min(total, buffer.byteLength)) {
      var len = dv.getUint32(off, true);
      var type = dv.getUint32(off + 4, true);
      var data = new Uint8Array(buffer, off + 8, len);
      chunks.push({ type: type, data: data });
      if (type === JSON_TYPE) {
        var text = new TextDecoder('utf-8').decode(data).replace(/[\s\u0000]+$/, '');
        json = JSON.parse(text);
      }
      off += 8 + len;
    }
    if (!json) throw new Error('GLB 中未找到 JSON chunk');
    return { json: json, chunks: chunks };
  }

  function buildGLB(json, chunks) {
    var jsonBytes = new TextEncoder().encode(JSON.stringify(json));
    var jp = (4 - (jsonBytes.length % 4)) % 4;
    if (jp) {
      var padded = new Uint8Array(jsonBytes.length + jp);
      padded.set(jsonBytes);
      for (var k = jsonBytes.length; k < padded.length; k++) padded[k] = 0x20;
      jsonBytes = padded;
    }
    var parts = [], total = 12;
    chunks.forEach(function (c) {
      var payload = c.type === JSON_TYPE ? jsonBytes : c.data;
      total += 8 + payload.length;
      parts.push({ type: c.type, data: payload });
    });
    var out = new Uint8Array(total);
    var dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46546C67, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, total, true);
    var o = 12;
    parts.forEach(function (p) {
      dv.setUint32(o, p.data.length, true);
      dv.setUint32(o + 4, p.type, true);
      out.set(p.data, o + 8);
      o += 8 + p.data.length;
    });
    return out;
  }

  /* ---------------- 材质字段读写（兼容 SpecGloss） ---------------- */
  function specGlossOf(m) {
    return (m.extensions && m.extensions[SPEC_GLOSS]) || null;
  }
  function getBaseColor(m) {
    var pbr = m.pbrMetallicRoughness || {};
    if (pbr.baseColorFactor) return pbr.baseColorFactor.slice();
    var sg = specGlossOf(m);
    if (sg && sg.diffuseFactor) return sg.diffuseFactor.slice();
    return [1, 1, 1, 1];
  }
  function setBaseColor(m, arr) {
    if (!m.pbrMetallicRoughness) m.pbrMetallicRoughness = {};
    m.pbrMetallicRoughness.baseColorFactor = arr.slice();
    var sg = specGlossOf(m);
    if (sg && sg.diffuseFactor) sg.diffuseFactor = arr.slice();
  }
  function getFactor(m, key, def) {
    var pbr = m.pbrMetallicRoughness || {};
    return (pbr[key] !== undefined) ? pbr[key] : def;
  }
  function factorToHex(f) {
    function c(v) {
      v = (v === undefined || v === null) ? 1 : v;
      var n = Math.max(0, Math.min(255, Math.round(v * 255)));
      return ('0' + n.toString(16)).slice(-2);
    }
    return '#' + c(f[0]) + c(f[1]) + c(f[2]);
  }
  function hexToFactor(hex) {
    var n = parseInt(hex.slice(1), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  function hasTexture(m) {
    var pbr = m.pbrMetallicRoughness || {};
    if (pbr.baseColorTexture) return true;
    var sg = specGlossOf(m);
    return !!(sg && sg.diffuseTexture);
  }

  /* ---------------- three.js 预览 ---------------- */
  function initPreview() {
    var vp = $('viewport');
    var scene = new THREE.Scene();
    scene.background = new THREE.Color(0x17181b);
    var camera = new THREE.PerspectiveCamera(45, 1, 0.1, 10000);
    camera.position.set(6, 5, 8);
    var renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    vp.appendChild(renderer.domElement);
    var controls = new THREE.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;

    scene.add(new THREE.AmbientLight(0xffffff, 0.85));
    var d1 = new THREE.DirectionalLight(0xffffff, 0.9); d1.position.set(8, 12, 6); scene.add(d1);
    var d2 = new THREE.DirectionalLight(0xffffff, 0.5); d2.position.set(-8, 4, -6); scene.add(d2);
    var grid = new THREE.GridHelper(40, 40, 0x3a3d44, 0x2b2d32);
    grid.position.y = -0.001;
    grid.visible = false; // 默认隐藏，需要时由「显示网格」开关打开
    scene.add(grid);

    state.scene = scene; state.camera = camera; state.renderer = renderer;
    state.controls = controls; state.grid = grid;

    function resize() {
      var w = vp.clientWidth, h = vp.clientHeight;
      if (!w || !h) return;
      camera.aspect = w / h; camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
    }
    window.addEventListener('resize', resize);
    resize();
    (function loop() {
      requestAnimationFrame(loop);
      controls.update();
      updateBillboardPreview();
      renderer.render(scene, camera);
    })();
  }

  // 朝向固定为竖直轴：对应 SU 软件蓝色轴 = GLB/glTF 的 Y 轴 = Babylon BILLBOARDMODE_Y(2)。
  // 贴片保持竖直，只绕竖直轴水平转向镜头（植物/树木贴片标准做法）。
  var BB_MODE = 2;
  function bbModeValue() { return BB_MODE; }
  function bbModeLabel() { return '竖直轴（SU 蓝轴）'; }

  // 设置对象的世界朝向，并抵消父级旋转（让 billboard 不受模型根/祖先旋转影响）
  function setWorldQuatIgnoringParent(obj, worldQ) {
    if (obj.parent) {
      var pq = new THREE.Quaternion();
      obj.parent.getWorldQuaternion(pq);
      obj.quaternion.copy(pq.invert().multiply(worldQ));
    } else {
      obj.quaternion.copy(worldQ);
    }
  }

  // 在 three.js 预览中让带前缀的贴片实时面向镜头（仅影响预览，不改导出数据）
  // 关键修复：不能把世界姿态整个替换成「绕 Y 轴旋转」，那隐含假设贴片「上方=局部+Y、正面=局部+Z」。
  // 但 SU/SimLab 导出的贴片常见「上方=局部+Z、正面=局部-Y」，直接替换会把贴片放倒/侧翻。
  // 正确做法：保留对象加载时的原始世界姿态 origWorldQuat，只叠加一个绕世界 Y 轴的增量角，
  // 使贴片「真实的正面法线」的水平投影指向相机。因为只绕世界 Y 轴转，贴片始终竖直。
  function updateBillboardPreview() {
    if (!state.bbPreview || !state.bbObjs.length || !state.camera) return;
    var YAXIS = new THREE.Vector3(0, 1, 0);
    for (var i = 0; i < state.bbObjs.length; i++) {
      var rec = state.bbObjs[i];
      var o = rec.obj;
      var wp = new THREE.Vector3();
      o.getWorldPosition(wp);
      // 原始姿态下的正面法线（世界空间），投影到水平面
      var front = rec.frontWorld ? rec.frontWorld.clone() : new THREE.Vector3(0, 0, 1);
      front.y = 0;
      if (front.lengthSq() < 1e-9) front.set(0, 0, 1);
      front.normalize();
      // 从贴片指向相机的水平方向
      var toCam = new THREE.Vector3(state.camera.position.x - wp.x, 0, state.camera.position.z - wp.z);
      if (toCam.lengthSq() < 1e-9) continue;
      toCam.normalize();
      // 绕 Y 轴把 front 旋到 toCam 的增量角：θ = atan2(cross.y, dot)
      var crossY = front.z * toCam.x - front.x * toCam.z;
      var dot = front.x * toCam.x + front.z * toCam.z;
      var theta = Math.atan2(crossY, dot);
      var yawQ = new THREE.Quaternion().setFromAxisAngle(YAXIS, theta);
      // 目标世界姿态 = 绕Y增量 × 原始世界姿态（保留贴片自身竖直轴向）
      var targetWorldQ = yawQ.multiply(rec.origWorldQuat);
      setWorldQuatIgnoringParent(o, targetWorldQ);
    }
  }

  // 推断一个 mesh 的「正面法线」（局部空间）：优先取 NORMAL 属性的平均法线，
  // 若法线接近 0 则用包围盒最薄轴。返回局部向量，调用时再变换到世界。
  function inferFrontLocal(mesh) {
    var geo = mesh && mesh.geometry;
    if (!geo) return new THREE.Vector3(0, 0, 1);
    var nrm = geo.attributes && geo.attributes.normal;
    if (nrm && nrm.count) {
      var sx = 0, sy = 0, sz = 0, step = Math.max(1, Math.floor(nrm.count / 256));
      for (var i = 0; i < nrm.count; i += step) {
        sx += nrm.getX(i); sy += nrm.getY(i); sz += nrm.getZ(i);
      }
      var v = new THREE.Vector3(sx, sy, sz);
      if (v.lengthSq() > 1e-9) return v.normalize();
    }
    return new THREE.Vector3(0, 0, 1);
  }

  // 按前缀收集预览目标 three 对象（自身或祖先名带前缀），并保存原始朝向以便还原
  // 导入模型后自动收集并自动开启 billboard 预览（无需手动勾选）——「导入后直接看」。
  function collectBillboardObjs() {
    state.bbObjs = [];
    var cb = $('bbPreview');
    if (!state.modelRoot || !state.json || !state.json.nodes) {
      state.bbPreview = false;
      if (cb) cb.checked = false;
      return;
    }
    var prefix = bbPrefix();
    // three.js 加载 GLB 后保留节点名（重名会加后缀，但前缀仍在）。直接按前缀匹配
    // 对象自身或祖先名，与 glTF 侧识别规则保持一致，且不受重名重命名影响。
    state.modelRoot.traverse(function (o) {
      var cur = o, hit = false, g = 0;
      while (cur && g++ < 1000) {
        if (nameHasPrefix(cur.name, prefix)) { hit = true; break; }
        if (cur === state.modelRoot) break;
        cur = cur.parent;
      }
      if (hit && (o.isMesh || o.children && o.children.length === 0)) {
        // 记录加载时的原始世界姿态，以及「正面法线」在世界空间的方向。
        // billboard 时只在此基础上叠加绕世界 Y 的旋转，保留贴片自身竖直轴向。
        var origWorldQuat = new THREE.Quaternion();
        o.getWorldQuaternion(origWorldQuat);
        var frontLocal = inferFrontLocal(o);
        var frontWorld = frontLocal.clone().applyQuaternion(origWorldQuat);
        state.bbObjs.push({
          obj: o,
          origQ: o.quaternion.clone(),
          origWorldQuat: origWorldQuat,
          frontWorld: frontWorld
        });
      }
    });
    // 命中前缀组件即自动开启视口 billboard 预览
    if (state.bbObjs.length) {
      state.bbPreview = true;
      if (cb) cb.checked = true;
    } else {
      state.bbPreview = false;
      if (cb) cb.checked = false;
    }
  }

  function toggleBillboardPreview(on) {
    state.bbPreview = !!on;
    if (!on) {
      state.bbObjs.forEach(function (o) { o.obj.quaternion.copy(o.origQ); });
    }
  }

  function clearModel() {
    if (!state.modelRoot) return;
    state.scene.remove(state.modelRoot);
    state.modelRoot.traverse(function (o) {
      if (o.geometry) o.geometry.dispose();
    });
    state.modelRoot = null;
    state.matMap = {};
  }

  function loadPreview(buffer, onDone) {
    setLoading(true, '正在构建 3D 预览…');
    var loader = new THREE.GLTFLoader();
    loader.parse(buffer, '', function (gltf) {
      clearModel();
      var root = gltf.scene;
      // 材质名 -> three 材质
      var map = {};
      root.traverse(function (obj) {
        if (!obj.material) return;
        var mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        mats.forEach(function (mm) {
          if (!mm.name) return;
          (map[mm.name] = map[mm.name] || []).push(mm);
        });
      });
      state.matMap = map;
      // 居中
      var box = new THREE.Box3().setFromObject(root);
      var size = box.getSize(new THREE.Vector3());
      var center = box.getCenter(new THREE.Vector3());
      root.position.sub(center);
      var maxDim = Math.max(size.x, size.y, size.z) || 1;
      state.scene.add(root);
      state.modelRoot = root;
      collectBillboardObjs();
      // 导入后自动识别 BB_ 前缀组件：更新结果提示并启用「标记并导出」（导入后直接看，无需手动点识别）
      if (typeof doMatchBillboard === 'function') doMatchBillboard();
      // 参考网格贴合模型底部，尺寸取水平最大跨度并向上取整到整十
      updateGrid(size, center);
      fitCamera(maxDim);
      setLoading(false);
      if (onDone) onDone();
    }, function (err) {
      setLoading(false);
      setStatus('预览失败：' + (err && err.message ? err.message : err));
    });
  }

  function updateGrid(size, center) {
    if (!state.grid) return;
    var span = Math.max(size.x, size.z, 1);
    var gridSize = Math.max(10, Math.ceil(span / 10) * 10);
    var divisions = Math.min(100, Math.max(10, Math.round(gridSize / (span / 40))));
    state.scene.remove(state.grid);
    var grid = new THREE.GridHelper(gridSize, divisions, 0x3a3d44, 0x2b2d32);
    grid.position.y = -center.y - size.y / 2 - 0.01; // 模型底部
    grid.visible = $('showGrid').checked;
    state.scene.add(grid);
    state.grid = grid;
  }

  function fitCamera(maxDim) {
    var fov = state.camera.fov * Math.PI / 180;
    var dist = (maxDim / 2) / Math.tan(fov / 2) * 1.5;
    state.camera.position.set(dist * 0.75, dist * 0.65, dist);
    state.camera.near = Math.max(maxDim / 1000, 0.01);
    state.camera.far = maxDim * 20;
    state.camera.updateProjectionMatrix();
    state.controls.target.set(0, 0, 0);
    state.controls.update();
  }

  function applyMaterialToThree(i) {
    var m = state.json.materials[i];
    if (!m) return;
    var targets = state.matMap[m.name] || [];
    var c = getBaseColor(m);
    var metallic = getFactor(m, 'metallicFactor', 1);
    var roughness = getFactor(m, 'roughnessFactor', 1);
    var mode = m.alphaMode || 'OPAQUE';
    var doubleSided = !!m.doubleSided;
    targets.forEach(function (t) {
      if (t.color && t.color.setRGB) t.color.setRGB(c[0], c[1], c[2]);
      if ('metalness' in t) t.metalness = metallic;
      if ('roughness' in t) t.roughness = roughness;
      if ('opacity' in t) t.opacity = (mode === 'BLEND') ? (c[3] === undefined ? 1 : c[3]) : 1;
      if ('transparent' in t) t.transparent = (mode === 'BLEND');
      if ('alphaTest' in t) t.alphaTest = (mode === 'MASK') ? (m.alphaCutoff !== undefined ? m.alphaCutoff : 0.5) : 0;
      if ('side' in t) t.side = doubleSided ? THREE.DoubleSide : THREE.FrontSide;
      if (t.needsUpdate !== undefined) t.needsUpdate = true;
    });
  }

  /* ---------------- 材质列表 UI ---------------- */
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function renderMaterials() {
    var list = $('materialList');
    var mats = state.json.materials || [];
    $('matCount').textContent = mats.length;
    if (!mats.length) {
      list.innerHTML = '<div class="list-empty">该模型没有材质</div>';
      return;
    }
    var html = '';
    mats.forEach(function (m, i) {
      var c = getBaseColor(m);
      var metallic = getFactor(m, 'metallicFactor', 1);
      var roughness = getFactor(m, 'roughnessFactor', 1);
      var mode = m.alphaMode || 'OPAQUE';
      var name = m.name || ('<未命名 ' + i + '>');
      var alpha = (c[3] === undefined) ? 1 : c[3];
      html += ''
        + '<div class="mat-card" data-card="' + i + '">'
        + '  <div class="mat-card-head" data-toggle="' + i + '">'
        + '    <span class="swatch" id="swatch-' + i + '" style="background:' + factorToHex(c) + '"></span>'
        + '    <span class="mat-name" title="' + escapeHtml(name) + '">' + escapeHtml(name) + (hasTexture(m) ? '<span class="texture-tag">▣贴图</span>' : '') + '</span>'
        + '    <span class="mat-mode ' + mode + '" id="mode-' + i + '">' + mode + '</span>'
        + '    <span class="chevron">▶</span>'
        + '  </div>'
        + '  <div class="mat-body hidden" data-body="' + i + '">'
        + '    <div class="field"><label>基础颜色 baseColorFactor</label>'
        + '      <div class="field-row">'
        + '        <input type="color" id="color-' + i + '" value="' + factorToHex(c) + '" data-i="' + i + '">'
        + '        <span class="range-val" style="width:auto">' + factorToHex(c) + '</span>'
        + '        <span class="range-val" style="margin-left:auto">α</span>'
        + '        <input type="number" id="alpha-' + i + '" min="0" max="1" step="0.01" value="' + alpha + '" data-i="' + i + '">'
        + '      </div>'
        + '    </div>'
        + '    <div class="field"><label>金属度 metallicFactor</label>'
        + '      <div class="field-row"><input type="range" id="metal-' + i + '" min="0" max="1" step="0.01" value="' + metallic + '" data-i="' + i + '"><span class="range-val" id="metalv-' + i + '">' + (+metallic).toFixed(2) + '</span></div>'
        + '    </div>'
        + '    <div class="field"><label>粗糙度 roughnessFactor</label>'
        + '      <div class="field-row"><input type="range" id="rough-' + i + '" min="0" max="1" step="0.01" value="' + roughness + '" data-i="' + i + '"><span class="range-val" id="roughv-' + i + '">' + (+roughness).toFixed(2) + '</span></div>'
        + '    </div>'
        + '    <div class="field"><label>透明模式 alphaMode</label>'
        + '      <div class="field-row"><select id="modeSel-' + i + '" data-i="' + i + '">'
        + opt('OPAQUE', mode) + opt('MASK', mode) + opt('BLEND', mode)
        + '      </select></div>'
        + '    </div>'
        + '    <div class="field"><label class="mini-check"><input type="checkbox" id="ds-' + i + '" data-i="' + i + '"' + (m.doubleSided ? ' checked' : '') + '> 双面显示 doubleSided</label></div>'
        + '  </div>'
        + '</div>';
    });
    list.innerHTML = html;
    bindMaterialEvents();
    applySearch();
  }

  function opt(v, cur) {
    return '<option value="' + v + '"' + (v === cur ? ' selected' : '') + '>' + v + '</option>';
  }

  function bindMaterialEvents() {
    var list = $('materialList');
    list.querySelectorAll('[data-toggle]').forEach(function (el) {
      el.addEventListener('click', function () {
        var i = +el.getAttribute('data-toggle');
        var card = list.querySelector('[data-card="' + i + '"]');
        var body = list.querySelector('[data-body="' + i + '"]');
        card.classList.toggle('open');
        body.classList.toggle('hidden');
      });
    });
    list.querySelectorAll('input[type=color]').forEach(function (el) {
      el.addEventListener('input', function () {
        var i = +el.getAttribute('data-i');
        var c = getBaseColor(state.json.materials[i]);
        var rgb = hexToFactor(el.value);
        setBaseColor(state.json.materials[i], [rgb[0], rgb[1], rgb[2], c[3]]);
        $('swatch-' + i).style.background = el.value;
        el.nextElementSibling.textContent = el.value;
        applyMaterialToThree(i);
      });
    });
    list.querySelectorAll('input[id^=alpha-]').forEach(function (el) {
      el.addEventListener('input', function () {
        var i = +el.getAttribute('data-i');
        var v = parseFloat(el.value);
        if (isNaN(v)) return;
        v = Math.max(0, Math.min(1, v));
        var c = getBaseColor(state.json.materials[i]);
        setBaseColor(state.json.materials[i], [c[0], c[1], c[2], v]);
        applyMaterialToThree(i);
      });
    });
    list.querySelectorAll('input[type=range]').forEach(function (el) {
      el.addEventListener('input', function () {
        var i = +el.getAttribute('data-i');
        var v = parseFloat(el.value);
        var m = state.json.materials[i];
        if (!m.pbrMetallicRoughness) m.pbrMetallicRoughness = {};
        if (el.id.indexOf('metal-') === 0) {
          m.pbrMetallicRoughness.metallicFactor = v;
          $('metalv-' + i).textContent = v.toFixed(2);
        } else {
          m.pbrMetallicRoughness.roughnessFactor = v;
          $('roughv-' + i).textContent = v.toFixed(2);
        }
        applyMaterialToThree(i);
      });
    });
    list.querySelectorAll('select').forEach(function (el) {
      el.addEventListener('change', function () {
        var i = +el.getAttribute('data-i');
        state.json.materials[i].alphaMode = el.value;
        var badge = $('mode-' + i);
        badge.textContent = el.value;
        badge.className = 'mat-mode ' + el.value;
        applyMaterialToThree(i);
      });
    });
    list.querySelectorAll('input[type=checkbox]').forEach(function (el) {
      el.addEventListener('change', function () {
        var i = +el.getAttribute('data-i');
        state.json.materials[i].doubleSided = el.checked;
        applyMaterialToThree(i);
      });
    });
  }

  function applySearch() {
    var q = $('search').value.trim().toLowerCase();
    $('materialList').querySelectorAll('.mat-card').forEach(function (card) {
      var i = +card.getAttribute('data-card');
      var name = (state.json.materials[i].name || '').toLowerCase();
      card.style.display = (!q || name.indexOf(q) >= 0) ? '' : 'none';
    });
  }

  /* ---------------- 一键修复（移植自验证过的 Python 脚本） ---------------- */
  function applyFix() {
    var names = $('transparentNames').value.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    var transparent = {};
    names.forEach(function (n) { transparent[n] = true; });
    var mats = state.json.materials || [];
    var nExt = 0, nOpaque = 0, nMask = 0, nBase = 0;

    mats.forEach(function (m) {
      var sg = specGlossOf(m);
      if (!m.pbrMetallicRoughness) m.pbrMetallicRoughness = {};
      var pbr = m.pbrMetallicRoughness;
      if (sg) {
        if (pbr.baseColorFactor === undefined) pbr.baseColorFactor = sg.diffuseFactor ? sg.diffuseFactor.slice() : [1, 1, 1, 1];
        if (pbr.baseColorTexture === undefined && sg.diffuseTexture) pbr.baseColorTexture = sg.diffuseTexture;
        delete m.extensions[SPEC_GLOSS];
        if (!Object.keys(m.extensions).length) delete m.extensions;
        nExt++;
      }
      if (pbr.baseColorFactor === undefined) { pbr.baseColorFactor = [1, 1, 1, 1]; nBase++; }
      if (m.alphaMode === 'MASK') {
        if (transparent[m.name]) { m.alphaCutoff = 0.5; nMask++; }
        else { m.alphaMode = 'OPAQUE'; nOpaque++; }
      }
    });

    ['extensionsUsed', 'extensionsRequired'].forEach(function (key) {
      if (Array.isArray(state.json[key])) {
        state.json[key] = state.json[key].filter(function (e) { return e !== SPEC_GLOSS; });
        if (!state.json[key].length) delete state.json[key];
      }
    });

    setStatus('已修复：移除 SpecGloss ' + nExt + ' 个，MASK→OPAQUE ' + nOpaque + ' 个，保留镂空 ' + nMask + ' 个');
    var rebuilt = buildGLB(state.json, state.chunks);
    state.rawBuffer = rebuilt.buffer.slice(rebuilt.byteOffset, rebuilt.byteOffset + rebuilt.byteLength);
    renderMaterials();
    loadPreview(state.rawBuffer);
  }

  /* ---------------- 导入 / 导出 ---------------- */
  function loadBuffer(buffer, name, size) {
    try {
      var parsed = parseGLB(buffer);
      state.json = parsed.json;
      state.chunks = parsed.chunks;
      state.rawBuffer = buffer;
      state.fileName = name.replace(/\.glb$/i, '');
      bbTargets = []; $('bbExport').disabled = true; $('bbResult').textContent = '导入模型后点「识别组件」确认目标。';
      $('emptyHint').classList.add('hidden');
      $('stats').classList.remove('hidden');
      $('statFile').textContent = name;
      $('statMat').textContent = (state.json.materials || []).length;
      $('statMesh').textContent = (state.json.meshes || []).length;
      $('statSize').textContent = (size / 1048576).toFixed(1) + ' MB';
      $('search').disabled = false;
      ['btnFix', 'btnReset', 'btnExport'].forEach(function (id) { $(id).disabled = false; });
      renderMaterials();
      loadPreview(state.rawBuffer, function () { setStatus('已加载：' + name); });
    } catch (err) {
      setLoading(false);
      setStatus('解析失败：' + err.message);
      alert('无法解析该 GLB 文件：\n' + err.message);
    }
  }

  function openFile(file) {
    if (!file || !/\.glb$/i.test(file.name)) { setStatus('请选择 .glb 文件'); return; }
    setLoading(true, '正在读取文件…');
    var fr = new FileReader();
    fr.onload = function (e) { loadBuffer(e.target.result, file.name, file.size); };
    fr.onerror = function () { setLoading(false); setStatus('文件读取失败'); };
    fr.readAsArrayBuffer(file);
  }

  function exportGLB() {
    if (!state.json) return;
    var out = buildGLB(state.json, state.chunks);
    var blob = new Blob([out], { type: 'model/gltf-binary' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = state.fileName + '_材质编辑.glb';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setStatus('已导出：' + a.download);
  }

  /* ---------------- 设置方案：导出 / 导入（跨 GLB 复用） ---------------- */
  function exportPreset() {
    if (!state.json) { setStatus('请先导入 GLB 文件'); return; }
    var mats = state.json.materials || [];
    var list = mats.map(function (m) {
      var c = getBaseColor(m);
      return {
        name: m.name || '',
        baseColorFactor: [c[0], c[1], c[2], (c[3] === undefined ? 1 : c[3])],
        metallicFactor: getFactor(m, 'metallicFactor', 1),
        roughnessFactor: getFactor(m, 'roughnessFactor', 1),
        alphaMode: m.alphaMode || 'OPAQUE',
        alphaCutoff: (m.alphaCutoff === undefined ? null : m.alphaCutoff),
        doubleSided: !!m.doubleSided
      };
    });
    var preset = {
      format: 'glb-material-preset',
      version: 1,
      exportedAt: new Date().toISOString(),
      sourceFile: state.fileName,
      materialCount: mats.length,
      transparentNames: $('transparentNames').value,
      materials: list
    };
    var text = '\ufeff' + JSON.stringify(preset, null, 2);
    var blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = (state.fileName || 'model') + '_材质设置.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setStatus('已导出设置方案：' + list.length + ' 个材质');
  }

  function importPreset(file) {
    if (!file) return;
    if (!state.json) { setStatus('请先导入 GLB 文件，再应用设置方案'); return; }
    var fr = new FileReader();
    fr.onload = function (e) {
      var preset;
      try {
        preset = JSON.parse(String(e.target.result).replace(/^\uFEFF/, ''));
      } catch (err) {
        setStatus('导入失败：不是有效的 JSON 文件');
        alert('配置文件不是有效的 JSON：\n' + err.message);
        return;
      }
      if (!preset || !Array.isArray(preset.materials)) {
        setStatus('导入失败：配置格式不正确');
        alert('配置文件格式不正确：缺少 materials 数组。');
        return;
      }
      var byName = {};
      preset.materials.forEach(function (pm) {
        if (pm && typeof pm.name === 'string') byName[pm.name] = pm;
      });
      var mats = state.json.materials || [];
      var matched = 0, unmatched = [];
      mats.forEach(function (m, i) {
        var pm = byName[m.name];
        if (!pm) { unmatched.push(m.name || ('<未命名' + i + '>')); return; }
        if (Array.isArray(pm.baseColorFactor) && pm.baseColorFactor.length >= 3) {
          setBaseColor(m, pm.baseColorFactor);
        }
        if (!m.pbrMetallicRoughness) m.pbrMetallicRoughness = {};
        if (pm.metallicFactor !== undefined) m.pbrMetallicRoughness.metallicFactor = pm.metallicFactor;
        if (pm.roughnessFactor !== undefined) m.pbrMetallicRoughness.roughnessFactor = pm.roughnessFactor;
        if (pm.alphaMode !== undefined) m.alphaMode = pm.alphaMode;
        if (pm.alphaCutoff !== undefined && pm.alphaCutoff !== null) m.alphaCutoff = pm.alphaCutoff;
        else if (m.alphaMode === 'MASK' && m.alphaCutoff === undefined) m.alphaCutoff = 0.5;
        if (pm.doubleSided !== undefined) m.doubleSided = !!pm.doubleSided;
        matched++;
      });
      if (typeof preset.transparentNames === 'string') $('transparentNames').value = preset.transparentNames;
      renderMaterials();
      var rebuilt = buildGLB(state.json, state.chunks);
      state.rawBuffer = rebuilt.buffer.slice(rebuilt.byteOffset, rebuilt.byteOffset + rebuilt.byteLength);
      loadPreview(state.rawBuffer);
      var msg = '已应用设置方案：匹配 ' + matched + ' 个材质';
      if (unmatched.length) msg += '，未匹配 ' + unmatched.length + ' 个（' + unmatched.slice(0, 3).join('、') + (unmatched.length > 3 ? '…' : '') + '）';
      setStatus(msg);
    };
    fr.onerror = function () { setStatus('设置方案读取失败'); };
    fr.readAsText(file, 'utf-8');
  }

  /* ---------------- 面朝向：双面显示 / 翻转几何绕序 ---------------- */
  function setAllDoubleSided(value) {
    if (!state.json) { setStatus('请先导入 GLB 文件'); return; }
    var mats = state.json.materials || [];
    var n = 0;
    mats.forEach(function (m) { m.doubleSided = value; n++; });
    // 同步预览中的 three 材质（无需重建几何）
    mats.forEach(function (m, i) { applyMaterialToThree(i); });
    renderMaterials();
    var rebuilt = buildGLB(state.json, state.chunks);
    state.rawBuffer = rebuilt.buffer.slice(rebuilt.byteOffset, rebuilt.byteOffset + rebuilt.byteLength);
    setStatus('已将全部 ' + n + ' 个材质设为' + (value ? '双面显示' : '单面显示'));
  }

  function compBytes(ct) {
    if (ct === 5120 || ct === 5121) return 1;
    if (ct === 5122 || ct === 5123) return 2;
    if (ct === 5125 || ct === 5126) return 4;
    return 0;
  }
  function typeComps(t) {
    return ({ SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 })[t] || 0;
  }
  function accInfo(json, ai) {
    var acc = json.accessors[ai];
    if (!acc || acc.bufferView === undefined) return null;
    var bv = json.bufferViews[acc.bufferView];
    if (!bv) return null;
    var cb = compBytes(acc.componentType), nc = typeComps(acc.type);
    var elem = cb * nc;
    if (!elem) return null;
    return {
      acc: acc, cb: cb, nc: nc, elem: elem,
      stride: bv.byteStride || elem,
      start: (bv.byteOffset || 0) + (acc.byteOffset || 0)
    };
  }
  function swapElems(bin, info, i, j) {
    var oi = info.start + i * info.stride, oj = info.start + j * info.stride;
    for (var k = 0; k < info.elem; k++) {
      var t = bin[oi + k]; bin[oi + k] = bin[oj + k]; bin[oj + k] = t;
    }
  }
  function negateFloats(bin, info, compIndex) {
    if (info.acc.componentType !== 5126) return;
    var dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    var from = (compIndex < 0 || compIndex >= info.nc) ? 0 : compIndex;
    var to = (compIndex < 0 || compIndex >= info.nc) ? info.nc - 1 : compIndex;
    for (var i = 0; i < info.acc.count; i++) {
      for (var c = from; c <= to; c++) {
        var off = info.start + i * info.stride + c * 4;
        if (off + 4 <= bin.length) dv.setFloat32(off, -dv.getFloat32(off, true), true);
      }
    }
  }

  function flipFaceOrientation() {
    if (!state.json || !state.json.meshes) { setStatus('请先导入 GLB 文件'); return; }
    var binChunk = null;
    for (var ci = 0; ci < state.chunks.length; ci++) {
      if (state.chunks[ci].type === BIN_TYPE) { binChunk = state.chunks[ci]; break; }
    }
    if (!binChunk) { setStatus('该 GLB 没有 BIN 数据块，无法翻转'); return; }
    var bin = binChunk.data, json = state.json;
    var swapped = {}, negated = {};
    var primCount = 0, triCount = 0;

    function doSwap(ai) {
      var info = accInfo(json, ai);
      if (!info) return 0;
      var cnt = 0;
      if (!swapped[ai]) {
        for (var t = 0; t + 2 < info.acc.count; t += 3) { swapElems(bin, info, t + 1, t + 2); cnt++; }
        swapped[ai] = true;
      }
      return cnt;
    }
    function doNegate(ai, ci) {
      var key = ai + ':' + ci;
      if (negated[key]) return;
      var info = accInfo(json, ai);
      if (!info) return;
      negateFloats(bin, info, ci);
      negated[key] = true;
    }

    try {
      (json.meshes || []).forEach(function (mesh) {
        (mesh.primitives || []).forEach(function (prim) {
          var mode = (prim.mode === undefined ? 4 : prim.mode);
          if (mode !== 4) return; // 仅处理三角面
          primCount++;
          if (prim.indices !== undefined) {
            triCount += doSwap(prim.indices);
          } else {
            var posInfo = null;
            Object.keys(prim.attributes || {}).forEach(function (k) {
              var ai = prim.attributes[k];
              var n = doSwap(ai);
              if (k === 'POSITION') { posInfo = accInfo(json, ai); triCount += n; }
            });
          }
          var attr = prim.attributes || {};
          if (attr.NORMAL !== undefined) doNegate(attr.NORMAL, -1);
          if (attr.TANGENT !== undefined) doNegate(attr.TANGENT, 3);
        });
      });
    } catch (err) {
      setStatus('翻转失败：' + err.message);
      return;
    }

    if (!primCount) { setStatus('该模型没有三角面图元，无法翻转'); return; }
    var rebuilt = buildGLB(json, state.chunks);
    state.rawBuffer = rebuilt.buffer.slice(rebuilt.byteOffset, rebuilt.byteOffset + rebuilt.byteLength);
    setStatus('已翻转 ' + primCount + ' 个图元 / 约 ' + triCount + ' 个三角面（再点一次可还原）');
    loadPreview(state.rawBuffer, function () { setStatus('已翻转 ' + triCount + ' 个三角面的朝向，并更新预览'); });
  }

  /* ---------------- Billboard 贴片：按组件名前缀（默认 BB_，不区分大小写）识别并写入标记 ---------------- */
  var bbTargets = []; // 命中的带 mesh 的 node 索引

  // 组件名前缀，不区分大小写；默认 BB_。支持自定义（如 BILLBOARD_）
  function bbPrefix() {
    return (($('bbPrefix').value || '').trim() || 'BB_').toLowerCase();
  }

  // 判定节点名是否以前缀开头（不区分大小写）
  function nameHasPrefix(name, prefix) {
    if (!name) return false;
    return String(name).toLowerCase().indexOf(prefix) === 0;
  }

  // 识别规则：节点自身/祖先节点名带前缀 → 该组件整个子树内的 mesh 全部命中。
  // 命名示例（SU 组件名）：BB_树1 / bb_草丛 / Bb_植物-02（前缀不区分大小写，xxx 为自定义名）
  function findBillboardTargets() {
    if (!state.json || !state.json.nodes) return [];
    var nodes = state.json.nodes;
    var prefix = bbPrefix();
    var parent = {};
    nodes.forEach(function (n, i) {
      (n.children || []).forEach(function (c) { parent[c] = i; });
    });
    // 该节点或其任一祖先是否带前缀
    function inPrefab(idx) {
      var cur = idx, guard = 0;
      while (cur !== undefined && guard++ < 1000) {
        if (nameHasPrefix(nodes[cur] && nodes[cur].name, prefix)) return true;
        cur = parent[cur];
      }
      return false;
    }
    function collectMeshNodes(idx, set, guard) {
      if (guard > 20000) return;
      var n = nodes[idx];
      if (!n) return;
      if (n.mesh !== undefined) set[idx] = true;
      (n.children || []).forEach(function (c) { collectMeshNodes(c, set, guard + 1); });
    }
    var targets = {};
    nodes.forEach(function (n, i) {
      if (inPrefab(i)) collectMeshNodes(i, targets, 0);
    });
    return Object.keys(targets).map(Number);
  }

  function doMatchBillboard() {
    if (!state.json) { setStatus('请先导入 GLB 文件'); return; }
    bbTargets = findBillboardTargets();
    var prefix = bbPrefix();
    var mode = bbModeValue();
    if (!bbTargets.length) {
      $('bbResult').innerHTML = '未找到以 <b>' + escapeHtml(prefix) + '</b> 开头的组件。<br>请在 SU 中给贴片组件加此前缀（如 BB_树）后重新导出。';
      $('bbExport').disabled = true;
      setStatus('Billboard 匹配：0 个网格');
      return;
    }
    // 汇总命中的组件名（前缀节点名），便于确认
    var nodes = state.json.nodes;
    var comps = {};
    bbTargets.forEach(function (i) {
      var n = nodes[i];
      if (n && nameHasPrefix(n.name, prefix)) comps[n.name] = true;
      // 前缀在祖先节点上时，找到最近的那个祖先名
      var p = parentOf(i), guard = 0;
      while (p !== undefined && guard++ < 1000) {
        if (nameHasPrefix(nodes[p] && nodes[p].name, prefix)) { comps[nodes[p].name] = true; break; }
        p = parentOf(p);
      }
    });
    var names = Object.keys(comps);
    $('bbResult').innerHTML = '<b style="color:#7fdda0">✓ 已自动生效</b>：' + bbTargets.length + ' 个网格正对镜头（' + bbModeLabel() + '）<br>组件：'
      + escapeHtml(names.slice(0, 10).join('、')) + (names.length > 10 ? ' 等 ' + names.length + ' 个' : '');
    $('bbExport').disabled = false;
    setStatus('Billboard 已自动生效：' + bbTargets.length + ' 个网格正对镜头（' + bbModeLabel() + '）');
  }

  // 节点父索引（供组件名汇总用）
  function parentOf(idx) {
    var nodes = state.json.nodes;
    for (var i = 0; i < nodes.length; i++) {
      if ((nodes[i].children || []).indexOf(idx) >= 0) return i;
    }
    return undefined;
  }

  function exportBillboardGLB() {
    if (!bbTargets.length) { doMatchBillboard(); if (!bbTargets.length) return; }
    var mode = bbModeValue();
    bbTargets.forEach(function (i) {
      var node = state.json.nodes[i];
      if (!node.extras) node.extras = {};
      node.extras.billboard = true;
      node.extras.billboardMode = mode;   // 1=X, 2=Y, 4=Z, 7=ALL（Babylon billboardMode 常量）
    });
    var rebuilt = buildGLB(state.json, state.chunks);
    state.rawBuffer = rebuilt.buffer.slice(rebuilt.byteOffset, rebuilt.byteOffset + rebuilt.byteLength);
    var blob = new Blob([rebuilt], { type: 'model/gltf-binary' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = state.fileName + '_billboard.glb';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setStatus('已导出：' + bbTargets.length + ' 个网格写入 Billboard 标记（' + bbModeLabel(mode) + '，billboardMode=' + mode + '）');
  }

  /* ---------------- 工具 ---------------- */
  function setLoading(on, text) {
    $('loading').classList.toggle('hidden', !on);
    if (text) $('loadingText').textContent = text;
  }
  function setStatus(s) { $('status').textContent = s; }

  /* ---------------- 事件绑定 ---------------- */
  $('btnOpen').addEventListener('click', function () { $('fileInput').click(); });
  $('fileInput').addEventListener('change', function (e) { openFile(e.target.files[0]); e.target.value = ''; });
  $('btnFix').addEventListener('click', applyFix);
  $('btnReset').addEventListener('click', function () {
    var box = state.modelRoot ? new THREE.Box3().setFromObject(state.modelRoot) : null;
    var maxDim = box ? Math.max.apply(null, box.getSize(new THREE.Vector3()).toArray()) : 10;
    fitCamera(maxDim || 10);
  });
  $('btnExport').addEventListener('click', exportGLB);
  $('search').addEventListener('input', applySearch);
  $('showGrid').addEventListener('change', function () {
    if (state.grid) state.grid.visible = this.checked;
  });
  $('btnDoubleSide').addEventListener('click', function () { setAllDoubleSided(true); });
  $('btnSingleSide').addEventListener('click', function () { setAllDoubleSided(false); });
  $('btnFlipFaces').addEventListener('click', flipFaceOrientation);
  $('btnBBMatch').addEventListener('click', doMatchBillboard);
  $('bbExport').addEventListener('click', exportBillboardGLB);
  $('bbPreview').addEventListener('change', function () { toggleBillboardPreview(this.checked); });
  $('bbPrefix').addEventListener('input', function () {
    bbTargets = []; $('bbExport').disabled = true;
    collectBillboardObjs(); // 前缀变化时同步重建预览目标并自动开启
    if (state.json && typeof doMatchBillboard === 'function') doMatchBillboard();
  });
  $('btnGetViewer').addEventListener('click', function () {
    var html = (typeof VIEWER_HTML !== 'undefined' && VIEWER_HTML) ? VIEWER_HTML : '';
    if (!html) { setStatus('查看器模板未内嵌'); return; }
    var blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = 'Billboard查看器.html';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setStatus('已下载：Billboard查看器.html（拖入带 BB_ 前缀的 GLB 即可预览）');
  });
  $('btnExportPreset').addEventListener('click', exportPreset);
  $('btnImportPreset').addEventListener('click', function () { $('presetInput').click(); });
  $('presetInput').addEventListener('change', function (e) {
    importPreset(e.target.files[0]);
    e.target.value = '';
  });

  /* ---------------- 模块间可拖动分隔条 ---------------- */
  (function initPanelResizers() {
    var KEY = 'glbEditor_panelHeights_v1';
    var saved = {};
    try { saved = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) {}
    var rzs = document.querySelectorAll('.panel-resizer');
    for (var i = 0; i < rzs.length; i++) {
      (function (rz) {
        var targetId = rz.getAttribute('data-target');
        var panel = $(targetId);
        if (!panel) return;
        // 恢复上次保存的高度
        if (typeof saved[targetId] === 'number' && saved[targetId] > 34) {
          panel.style.flex = '0 0 ' + saved[targetId] + 'px';
          panel.style.height = saved[targetId] + 'px';
        }
        rz.addEventListener('mousedown', function (e) {
          if (e.button !== 0) return;
          e.preventDefault();
          var startY = e.clientY;
          var startH = panel.getBoundingClientRect().height;
          rz.classList.add('dragging');
          document.body.classList.add('resizing');
          function onMove(ev) {
            var h = startH + (startY - ev.clientY);   // 向上拖 = 增高
            if (h < 34) h = 34;
            var maxH = Math.max(240, window.innerHeight - 140);
            if (h > maxH) h = maxH;
            panel.style.flex = '0 0 ' + h + 'px';
            panel.style.height = h + 'px';
          }
          function onUp() {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            rz.classList.remove('dragging');
            document.body.classList.remove('resizing');
            saved[targetId] = panel.getBoundingClientRect().height;
            try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch (e2) {}
          }
          document.addEventListener('mousemove', onMove);
          document.addEventListener('mouseup', onUp);
        });
      })(rzs[i]);
    }
  })();

  var vp = $('viewport');
  ['dragenter', 'dragover'].forEach(function (ev) {
    vp.addEventListener(ev, function (e) { e.preventDefault(); $('dropOverlay').classList.remove('hidden'); });
  });
  ['dragleave', 'drop'].forEach(function (ev) {
    vp.addEventListener(ev, function (e) { e.preventDefault(); $('dropOverlay').classList.add('hidden'); });
  });
  vp.addEventListener('drop', function (e) {
    if (e.dataTransfer.files && e.dataTransfer.files[0]) openFile(e.dataTransfer.files[0]);
  });

  initPreview();

  // 支持 ?file=xxx.glb 自动加载同目录下的模型（便于演示/自测）
  try {
    var m = location.search.match(/[?&]file=([^&]+)/);
    if (m) {
      var sample = decodeURIComponent(m[1]);
      setLoading(true, '正在加载 ' + sample + '…');
      fetch(sample).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.arrayBuffer();
      }).then(function (buf) {
        loadBuffer(buf, sample, buf.byteLength);
      }).catch(function (err) {
        setLoading(false);
        setStatus('示例加载失败：' + err.message);
      });
    }
  } catch (e) {}
})();
