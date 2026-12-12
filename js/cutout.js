/*
 * 抠图模块（我们自己的实现）
 * ------------------------------------------------------------
 * 说明：本文件为自研代码，不使用 rembg 等第三方抠图库。
 * 推理引擎：onnxruntime-web（MIT 协议），通过 CDN 加载。
 * 模型权重：U-2-Net 小模型 u2netp（Apache-2.0 协议），
 *           以 base64 文本分片放在本站 models/u2netp.b64.part*.txt，
 *           浏览器加载后拼接解码运行，图片不上传到任何服务器。
 * 流程：图片缩放至 320x320 → 按 U-2-Net 的均值/方差归一化 →
 *       模型推理得到前景概率图 → min-max 归一化为蒙版 →
 *       蒙版放大回原图尺寸 → 作为 alpha 通道合成透明 PNG。
 */
(function () {
  'use strict';

  var ORT_CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';
  var MODEL_PARTS = 4; // models/u2netp.b64.part00.txt ~ part03.txt
  var INPUT_SIZE = 320;
  // U-2-Net 训练时使用的归一化参数（ImageNet 均值/方差）
  var MEAN = [0.485, 0.456, 0.406];
  var STD = [0.229, 0.224, 0.225];

  var sessionPromise = null;

  // 懒加载 onnxruntime-web 脚本（页面已引入则直接复用）
  function loadOrt() {
    if (window.ort) return Promise.resolve(window.ort);
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = ORT_CDN + 'ort.min.js';
      s.onload = function () { resolve(window.ort); };
      s.onerror = function () { reject(new Error('抠图引擎加载失败，请检查网络后重试')); };
      document.head.appendChild(s);
    });
  }

  // 创建推理会话（只创建一次，之后复用）
  function getSession() {
    if (!sessionPromise) {
      sessionPromise = loadOrt().then(function (ort) {
        ort.env.wasm.wasmPaths = ORT_CDN;
        // 单线程即可，避免跨源隔离（COOP/COEP）要求，GitHub Pages 上可直接跑
        ort.env.wasm.numThreads = 1;
        // 模型以 base64 文本分片存放（方便通过文本通道发布），加载后拼接解码为字节
        var parts = [];
        for (var i = 0; i < MODEL_PARTS; i++) {
          parts.push(fetch('models/u2netp.b64.part0' + i + '.txt').then(function (r) {
            if (!r.ok) throw new Error('抠图模型加载失败');
            return r.text();
          }));
        }
        return Promise.all(parts).then(function (chunks) {
          var b64 = chunks.join('');
          var bin = atob(b64.replace(/\s+/g, ''));
          var bytes = new Uint8Array(bin.length);
          for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return ort.InferenceSession.create(bytes, {
            executionProviders: ['wasm']
          });
        });
      }).catch(function (err) {
        sessionPromise = null; // 失败后允许重试
        throw err;
      });
    }
    return sessionPromise;
  }

  // 把各种来源（dataURL / Blob / HTMLImageElement）统一读成 Image 对象
  function toImage(source) {
    return new Promise(function (resolve, reject) {
      if (source instanceof HTMLImageElement) {
        if (source.complete && source.naturalWidth) return resolve(source);
        source.onload = function () { resolve(source); };
        source.onerror = function () { reject(new Error('图片读取失败')); };
        return;
      }
      var url = source instanceof Blob ? URL.createObjectURL(source) : source;
      var img = new Image();
      img.onload = function () {
        if (source instanceof Blob) URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = function () { reject(new Error('图片读取失败')); };
      img.src = url;
    });
  }

  // 预处理：缩放至 320x320，像素归一化，排成 NCHW 张量数据
  function preprocess(img) {
    var canvas = document.createElement('canvas');
    canvas.width = INPUT_SIZE;
    canvas.height = INPUT_SIZE;
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, INPUT_SIZE, INPUT_SIZE);
    var data = ctx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE).data;
    var plane = INPUT_SIZE * INPUT_SIZE;
    var tensor = new Float32Array(3 * plane);
    for (var i = 0; i < plane; i++) {
      for (var c = 0; c < 3; c++) {
        var v = data[i * 4 + c] / 255;
        tensor[c * plane + i] = (v - MEAN[c]) / STD[c];
      }
    }
    return tensor;
  }

  // 后处理：概率图 min-max 归一化 → 放大回原图 → 合成透明 PNG
  function compose(img, mask) {
    var w = img.naturalWidth, h = img.naturalHeight;
    var min = Infinity, max = -Infinity, i;
    for (i = 0; i < mask.length; i++) {
      if (mask[i] < min) min = mask[i];
      if (mask[i] > max) max = mask[i];
    }
    var range = (max - min) || 1;

    // 先在 320x320 上生成灰度蒙版画布
    var maskCanvas = document.createElement('canvas');
    maskCanvas.width = INPUT_SIZE;
    maskCanvas.height = INPUT_SIZE;
    var mctx = maskCanvas.getContext('2d');
    var mimg = mctx.createImageData(INPUT_SIZE, INPUT_SIZE);
    for (i = 0; i < mask.length; i++) {
      var a = (mask[i] - min) / range;
      // 轻微收边：压掉极低的背景残留，让边缘更干净
      a = Math.max(0, Math.min(1, (a - 0.04) / 0.92));
      var o = i * 4;
      mimg.data[o] = mimg.data[o + 1] = mimg.data[o + 2] = 255;
      mimg.data[o + 3] = Math.round(a * 255);
    }
    mctx.putImageData(mimg, 0, 0);

    // 原图画布，用蒙版做 destination-in，只保留前景
    var out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    var octx = out.getContext('2d');
    octx.drawImage(img, 0, 0, w, h);
    octx.globalCompositeOperation = 'destination-in';
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = 'high';
    octx.drawImage(maskCanvas, 0, 0, w, h);
    return out.toDataURL('image/png');
  }

  /**
   * 对外接口：抠图
   * @param {string|Blob|HTMLImageElement} source 图片来源
   * @returns {Promise<string>} 透明底 PNG 的 dataURL
   */
  function removeBackground(source) {
    return Promise.all([getSession(), toImage(source)]).then(function (pair) {
      var session = pair[0], img = pair[1];
      var ort = window.ort;
      var input = new ort.Tensor('float32', preprocess(img),
        [1, 3, INPUT_SIZE, INPUT_SIZE]);
      var feeds = {};
      feeds[session.inputNames[0]] = input;
      return session.run(feeds).then(function (results) {
        var output = results[session.outputNames[0]];
        if (!output || !output.data) throw new Error('抠图模型没有返回结果');
        return compose(img, output.data);
      });
    }).catch(function (err) {
      // 统一成中文错误信息，方便界面直接提示
      if (err && /[\u4e00-\u9fff]/.test(err.message || '')) throw err;
      throw new Error('抠图失败：' + ((err && err.message) || '未知错误') +
        '（请确认页面是通过 http/https 打开的）');
    });
  }

  window.Cutout = { removeBackground: removeBackground };
})();
