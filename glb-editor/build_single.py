#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把 glb-editor 多文件版打包成单文件 index.html（自包含，双击离线可用）。
源文件：index.template.html / style.css / app.js / vendor/*.js / billboard-viewer.html / babylon-billboard.js
输出：index.html
用法：python build_single.py
"""
import os, json, io

BASE = os.path.dirname(os.path.abspath(__file__))

def read(name):
    with io.open(os.path.join(BASE, name), 'r', encoding='utf-8') as f:
        return f.read()

html = read('index.template.html')
css = read('style.css')
app = read('app.js')

three = read(os.path.join('vendor', 'three.min.js'))
orbit = read(os.path.join('vendor', 'controls_OrbitControls.js'))
loader = read(os.path.join('vendor', 'loaders_GLTFLoader.js'))

# 查看器 HTML：把 babylon-billboard.js 内联进去，作为可下载的自包含查看器
viewer = read('billboard-viewer.html')
bbjs = read('babylon-billboard.js')
viewer = viewer.replace('<script src="babylon-billboard.js"></script>',
                        '<script>\n' + bbjs + '\n</script>')
# 作为 JS 字符串常量注入（用 json.dumps 安全转义；把 </script> 拆开避免提前结束外层标签）
viewer_js = 'var VIEWER_HTML = ' + json.dumps(viewer, ensure_ascii=False) + ';\n'
viewer_js = viewer_js.replace('</script>', '<\\/script>')

import re

# 1) 内联 CSS
html = re.sub(r'<link[^>]*href=["\']style\.css["\'][^>]*>',
              lambda m: '<style>\n' + css + '\n</style>', html, count=1)

# 2) 逐个把外部脚本替换为内联脚本（用正则容忍缩进/属性差异）
def inline_script(h, src, code):
    pat = re.compile(r'[ \t]*<script[^>]*src=["\'][^"\']*' + re.escape(src) + r'["\'][^>]*>\s*</script>')
    return pat.sub(lambda m: '  <script>\n' + code + '\n  </script>', h, count=1)

html = inline_script(html, 'three.min.js', three)
html = inline_script(html, 'controls_OrbitControls.js', orbit)
html = inline_script(html, 'loaders_GLTFLoader.js', loader)
html = inline_script(html, 'app.js', viewer_js + app)  # 查看器常量置于 app.js 之前

out = os.path.join(BASE, 'index.html')
with io.open(out, 'w', encoding='utf-8') as f:
    f.write(html)

print('已生成单文件:', out)
print('大小: %.1f KB' % (len(html.encode('utf-8')) / 1024.0))
# 校验无残留外链
import re
left = re.findall(r'<script[^>]*src=|<link[^>]*href=', html)
print('残留外部 script/link 引用:', left if left else '无')
