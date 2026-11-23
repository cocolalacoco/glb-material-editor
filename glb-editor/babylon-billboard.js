/* ============================================================
 * babylon-billboard.js
 * 让 GLB 中被标记为 Billboard 的网格（树/草等贴片）始终正对镜头，
 * 且保持贴片自身的竖直姿态。
 *
 * 关键（修复"朝向不对/贴片躺倒"）：
 * Babylon 内置 billboardMode=2 隐含假设 mesh 局部「+Y 朝上、+Z 为正面」。
 * 但 SU/SimLab 导出的贴片常见「+Z 朝上、-Y 为正面」，直接用 billboardMode
 * 会把贴片放倒。因此这里改用自定义每帧旋转：保留 mesh 加载时的原始世界姿态，
 * 只叠加一个绕世界 Y 轴（竖直轴，对应 SU 蓝色轴）的增量角，使贴片真实正面
 * 法线的水平投影指向相机。这样贴片永远竖直，仅水平转向镜头。
 *
 * 用法（GLB 加载完成后调用其中一个）：
 *   applyGLBBillboards(scene);                       // 读取编辑器写入的 extras 标记
 *   applyBillboardsByPrefix(scene, "BB_");           // 按 SU 组件名前缀（不区分大小写）
 *   applyBillboardsByName(scene, "tree,grass,银杏");  // 按名称关键词兜底
 * ============================================================ */
(function (global) {
  'use strict';
  var B = global.BABYLON;
  if (!B) { console.warn('[billboard] 未找到 BABYLON 全局对象'); return; }

  var records = [];      // [{ mesh, origWorldQuat, frontWorld }]
  var loopRegistered = false;

  // 推断 mesh 的「正面法线」局部方向：取顶点法线平均值；退化时回退 +Z
  function inferFrontNormal(mesh) {
    var normals = null;
    try { normals = mesh.getVerticesData(B.VertexBuffer.NormalKind); } catch (e) {}
    if (normals && normals.length >= 3) {
      var count = normals.length / 3;
      var step = Math.max(1, Math.floor(count / 256));
      var sx = 0, sy = 0, sz = 0;
      for (var i = 0; i < count; i += step) {
        sx += normals[i * 3]; sy += normals[i * 3 + 1]; sz += normals[i * 3 + 2];
      }
      var v = new B.Vector3(sx, sy, sz);
      if (v.lengthSquared() > 1e-9) return v.normalize();
    }
    return new B.Vector3(0, 0, 1);
  }

  // 取节点当前的世界旋转四元数（已含 glTF 导入的所有父级坐标转换）
  function worldQuatOf(node) {
    node.computeWorldMatrix(true);
    var s = new B.Vector3(), r = new B.Quaternion(), p = new B.Vector3();
    node.getWorldMatrix().decompose(s, r, p);
    return r;
  }

  // 准备一个 mesh：记录原始世界姿态与正面法线（必须在任何 billboard 修改之前调用）
  function prepare(mesh) {
    if (!mesh || mesh.__bbPrepared) return;
    var wq = worldQuatOf(mesh);
    var frontWorld = inferFrontNormal(mesh).applyRotationQuaternion(wq);
    mesh.__bbPrepared = true;
    records.push({ mesh: mesh, origWorldQuat: wq.clone(), frontWorld: frontWorld });
  }

  // 每帧：目标世界姿态 = 绕Y增量 × 原始世界姿态；再换算为局部四元数（抵消父级旋转）
  function ensureLoop(scene) {
    if (loopRegistered) return;
    loopRegistered = true;
    scene.onBeforeRenderObservable.add(function () {
      if (!records.length || !scene.activeCamera) return;
      var cam = scene.activeCamera;
      var cp = cam.globalPosition || cam.position;
      for (var i = 0; i < records.length; i++) {
        var rec = records[i], mesh = rec.mesh;
        if (mesh.isDisposed && mesh.isDisposed()) continue;
        var wp = mesh.getAbsolutePosition();
        // 原始正面法线的水平投影
        var front = new B.Vector3(rec.frontWorld.x, 0, rec.frontWorld.z);
        if (front.lengthSquared() < 1e-9) front = new B.Vector3(0, 0, 1);
        front.normalize();
        // 贴片 -> 相机 的水平方向
        var toCam = new B.Vector3(cp.x - wp.x, 0, cp.z - wp.z);
        if (toCam.lengthSquared() < 1e-9) continue;
        toCam.normalize();
        // 绕世界 Y 从 front 转到 toCam 的增量角 θ = atan2(cross.y, dot)
        // 注意：Babylon 为左手坐标系，Quaternion.RotationAxis(Y, θ) 的旋转方向与
        // three.js（右手系）相反，故这里对叉积项取反，才能让正面真正转向相机。
        var crossY = front.z * toCam.x - front.x * toCam.z;
        var dot = front.x * toCam.x + front.z * toCam.z;
        var theta = Math.atan2(-crossY, dot);
        var yawQ = B.Quaternion.RotationAxis(B.Axis.Y, theta);
        var targetQ = yawQ.multiply(rec.origWorldQuat);
        // 世界姿态 -> 局部四元数：local = inverse(parentWorld) × target
        if (mesh.parent) {
          var pq = worldQuatOf(mesh.parent);
          mesh.rotationQuaternion = pq.invert().multiply(targetQ);
        } else {
          mesh.rotationQuaternion = targetQ;
        }
      }
    });
  }

  // 清空（重新加载模型时调用；一般无需手动调用）
  function reset() { records = []; loopRegistered = false; }
  global.resetBillboards = reset;

  // 从 glTF extras 读取标记
  function readExtraMode(mesh) {
    var md = mesh.metadata;
    if (!md) return 0;
    var ex = (md.gltf && md.gltf.extras) || md.extras || md;
    if (!ex) return 0;
    if (ex.billboard === true || ex.billboard === 'true' || ex.billboardMode) return 2;
    return 0;
  }

  function applyGLBBillboards(scene, opts) {
    if (!scene) return 0;
    opts = opts || {};
    var count = 0;
    scene.meshes.forEach(function (mesh) {
      if (readExtraMode(mesh)) { prepare(mesh); count++; }
    });
    if (count) ensureLoop(scene);
    if (opts.log !== false) console.log('[billboard] extras 标记生效：' + count + ' 个网格');
    return count;
  }

  function applyBillboardsByName(scene, keywords) {
    if (!scene) return 0;
    var kws = String(keywords || '').split(',')
      .map(function (s) { return s.trim().toLowerCase(); }).filter(Boolean);
    if (!kws.length) return 0;
    var count = 0;
    scene.meshes.forEach(function (mesh) {
      var pool = [];
      if (mesh.name) pool.push(String(mesh.name).toLowerCase());
      if (mesh.material && mesh.material.name) pool.push(String(mesh.material.name).toLowerCase());
      var p = mesh.parent, guard = 0;
      while (p && guard++ < 1000) { if (p.name) pool.push(String(p.name).toLowerCase()); p = p.parent; }
      var hit = kws.some(function (k) { return pool.some(function (s) { return s.indexOf(k) >= 0; }); });
      if (hit) { prepare(mesh); count++; }
    });
    if (count) ensureLoop(scene);
    console.log('[billboard] 名称匹配生效：' + count + ' 个网格');
    return count;
  }

  function applyBillboardsByPrefix(scene, prefix) {
    if (!scene) return 0;
    prefix = String(prefix || 'BB_').trim().toLowerCase() || 'bb_';
    function hasPrefix(s) { return !!s && String(s).toLowerCase().indexOf(prefix) === 0; }
    var count = 0;
    scene.meshes.forEach(function (mesh) {
      var hit = hasPrefix(mesh.name);
      if (!hit && mesh.material && mesh.material.name) hit = hasPrefix(mesh.material.name);
      var p = mesh.parent, guard = 0;
      while (!hit && p && guard++ < 1000) { if (p.name) hit = hasPrefix(p.name); p = p.parent; }
      if (hit) { prepare(mesh); count++; }
    });
    if (count) ensureLoop(scene);
    console.log('[billboard] 前缀「' + prefix + '」命中 ' + count + ' 个网格');
    return count;
  }

  function applyGLBBillboardsFromNodes(gltfNodes, scene) {
    if (!scene) return 0;
    var count = 0;
    (gltfNodes || []).forEach(function (node) {
      var ex = node.extras;
      if (!ex || !(ex.billboard === true || ex.billboardMode)) return;
      if (!node.name) return;
      var found = scene.getMeshByName(node.name);
      if (found) { prepare(found); count++; }
    });
    if (count) ensureLoop(scene);
    return count;
  }

  global.applyGLBBillboards = applyGLBBillboards;
  global.applyBillboardsByName = applyBillboardsByName;
  global.applyBillboardsByPrefix = applyBillboardsByPrefix;
  global.applyGLBBillboardsFromNodes = applyGLBBillboardsFromNodes;
})(window);
