(function () {
  'use strict';

  var OWNER = 'waibibabu23';
  var REPO = 'FOOD';
  var BRANCH = 'main';
  var API = 'https://api.github.com/repos/' + OWNER + '/' + REPO;
  var RAW = 'https://raw.githubusercontent.com/' + OWNER + '/' + REPO + '/' + BRANCH;

  var K = { cfg: 'food.cfg', menu: 'food.menu', orders: 'food.orders', pending: 'food.pending' };

  function $(s) { return document.querySelector(s); }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function lsGet(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function lsSet(k, v) { localStorage.setItem(k, JSON.stringify(v)); }

  function fetchT(url, opts, ms) {
    opts = opts || {};
    if (typeof AbortController === 'undefined') return fetch(url, opts);
    var ctl = new AbortController();
    var timer = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, ms || 12000);
    opts.signal = ctl.signal;
    return fetch(url, opts).then(function (r) { clearTimeout(timer); return r; },
      function (e) { clearTimeout(timer); throw e; });
  }

  function b64enc(text) {
    var bytes = new TextEncoder().encode(text);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  function b64dec(b64) {
    var bin = atob(String(b64).replace(/\s/g, ''));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  var cfg = Object.assign({ token: '' }, lsGet(K.cfg, {}));
  var menu = lsGet(K.menu, null);
  var orders = lsGet(K.orders, []);
  var pending = lsGet(K.pending, []);
  var sel = {};
  var currentTab = 'menu';
  var syncing = false;
  var syncStarted = 0;
  var lastSyncAt = null;
  var toastTimer = null;
  var editMode = false;
  var edClearPhoto = false;
  var catFilter = '';
  var orderEdit = false;
  var orderSel = {};
  var oTmp = null;
  var oTmpId = null;
  var odId = null;
  var odQty = {};
  var photoCache = {};
  var photoPending = {};
  var dbPromise = null;

  // ---------- GitHub ----------

  function gh(path, opts) {
    opts = opts || {};
    var headers = { 'Accept': 'application/vnd.github+json' };
    if (cfg.token) headers['Authorization'] = 'Bearer ' + cfg.token;
    var init = { method: opts.method || 'GET', headers: headers, cache: 'no-store' };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return fetchT(API + path, init, 15000).then(function (r) {
      if (!r.ok) {
        return r.text().then(function (t) {
          var msg = 'HTTP ' + r.status;
          try { var j = JSON.parse(t); if (j.message) msg += ' ' + j.message; } catch (e) {}
          var err = new Error(msg);
          err.status = r.status;
          throw err;
        });
      }
      return r.json();
    });
  }

  // 用 API 拿原始内容（raw.githubusercontent 在部分网络下不可用时兜底）
  function ghRawResp(path) {
    var headers = { 'Accept': 'application/vnd.github.raw+json' };
    if (cfg.token) headers['Authorization'] = 'Bearer ' + cfg.token;
    return fetchT(API + path, { headers: headers, cache: 'no-store' }, 12000).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r;
    });
  }

  function putFile(path, text, message, sha) {
    var body = { message: message, content: b64enc(text) };
    if (sha) body.sha = sha;
    return gh('/contents/' + path, { method: 'PUT', body: body });
  }

  function pullMenu() {
    return fetchT(RAW + '/data/menu.json?t=' + Date.now(), { cache: 'no-store' }, 10000).then(function (r) {
      if (!r.ok) throw new Error('菜单读取失败 HTTP ' + r.status);
      return r.json();
    }).catch(function () {
      return ghRawResp('/contents/data/menu.json').then(function (r) { return r.json(); });
    }).then(function (m) {
      menu = m;
      lsSet(K.menu, m);
    });
  }

  function pullOrders() {
    return gh('/contents/data/orders').then(function (list) {
      var files = (list || []).filter(function (f) { return f.type === 'file' && /\.json$/.test(f.name); });
      return Promise.all(files.map(function (f) {
        return fetchT(f.download_url + '?t=' + Date.now(), { cache: 'no-store' }, 10000)
          .then(function (r) { return r.ok ? r.json() : null; })
          .catch(function () { return null; })
          .then(function (j) {
            if (j) return j;
            return ghRawResp('/contents/data/orders/' + encodeURIComponent(f.name))
              .then(function (r) { return r.json(); })
              .catch(function () { return null; });
          });
      }));
    }, function (e) {
      if (e.status === 404) return [];
      throw e;
    }).then(function (loaded) {
      orders = loaded.filter(Boolean).sort(function (a, b) {
        return String(b.at || '').localeCompare(String(a.at || ''));
      });
      lsSet(K.orders, orders);
    });
  }

  function flushPending() {
    if (!pending.length) return Promise.resolve();
    var left = [];
    var chain = Promise.resolve();
    pending.forEach(function (p) {
      chain = chain.then(function () {
        return putFile(p.path, p.content, 'order ' + p.order.id)
          .catch(function () { left.push(p); });
      });
    });
    return chain.then(function () {
      pending = left;
      lsSet(K.pending, pending);
    });
  }

  function syncNow() {
    if (syncing && Date.now() - syncStarted < 60000) return;
    syncing = true;
    syncStarted = Date.now();
    setSync('同步中…');
    return flushPending()
      .then(pullMenu)
      .then(pullOrders)
      .then(function () {
        lastSyncAt = new Date();
        setSync('已同步 ' + hhmm(lastSyncAt));
        renderAll();
      })
      .catch(function (e) {
        var msg = e.message || '网络错误';
        if (e && e.name === 'AbortError') msg = '网络超时，稍后再试';
        else if (/rate limit/i.test(msg)) msg = 'GitHub 限流，稍后再试或到「设置」填 token';
        else if (/Bad credentials/i.test(msg)) msg = 'token 无效或已过期，请到「设置」更新';
        else if (!e.status) msg = '网络不可用，显示本地数据';
        setSync('同步失败 · ' + msg);
      })
      .then(function () { syncing = false; });
  }

  function setSync(text) { $('#syncState').textContent = text; }

  // 菜单写操作：读最新 → 改 → 带 sha 写回
  function updateMenu(mutator) {
    return gh('/contents/data/menu.json').then(function (j) {
      var latest = JSON.parse(b64dec(j.content));
      mutator(latest);
      return putFile('data/menu.json', JSON.stringify(latest, null, 2), 'update menu', j.sha)
        .then(function () {
          menu = latest;
          lsSet(K.menu, latest);
          renderAll();
          return latest;
        });
    });
  }

  // ---------- 数据 ----------

  function findItem(id) {
    if (!menu || !menu.categories) return null;
    for (var i = 0; i < menu.categories.length; i++) {
      var items = menu.categories[i].items || [];
      for (var j = 0; j < items.length; j++) if (items[j].id === id) return items[j];
    }
    return null;
  }

  function photoUrl(p) {
    if (!p) return '';
    if (/^https?:\/\//i.test(p)) return p;
    return RAW + '/' + String(p).replace(/^\.?\//, '');
  }

  function photoDb() {
    if (!dbPromise) {
      dbPromise = new Promise(function (resolve, reject) {
        var req;
        try { req = indexedDB.open('fooddb', 1); } catch (e) { reject(e); return; }
        req.onupgradeneeded = function () {
          var d = req.result;
          if (!d.objectStoreNames.contains('photos')) d.createObjectStore('photos');
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
    }
    return dbPromise;
  }

  function photoCacheLoad() {
    return photoDb().then(function (d) {
      return new Promise(function (resolve) {
        try {
          var tx = d.transaction('photos', 'readonly');
          var req = tx.objectStore('photos').openCursor();
          var out = {};
          req.onsuccess = function () {
            var cur = req.result;
            if (cur) { out[cur.key] = cur.value; cur.continue(); }
            else { photoCache = out; resolve(); }
          };
          req.onerror = function () { resolve(); };
        } catch (e) { resolve(); }
      });
    }).catch(function () {});
  }

  function photoCacheSave(path, dataUrl) {
    photoCache[path] = dataUrl;
    return photoDb().then(function (d) {
      return new Promise(function (resolve) {
        try {
          var tx = d.transaction('photos', 'readwrite');
          tx.objectStore('photos').put(dataUrl, path);
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { resolve(); };
        } catch (e) { resolve(); }
      });
    }).catch(function () {});
  }

  function photoSrc(p) {
    if (!p) return '';
    return photoCache[p] ? photoCache[p] : photoUrl(p);
  }

  function ensurePhoto(p) {
    if (!p || photoCache[p] || photoPending[p]) return;
    if (!/^data\//.test(p)) return;
    photoPending[p] = true;
    fetchT(photoUrl(p), {}, 10000)
      .then(function (r) { if (r.ok) return r.blob(); throw new Error('HTTP ' + r.status); })
      .catch(function () {
        return ghRawResp('/contents/' + p).then(function (r) { return r.blob(); });
      })
      .then(function (blob) {
        if (!blob) { delete photoPending[p]; return; }
        var fr = new FileReader();
        fr.onload = function () {
          photoCacheSave(p, fr.result).then(function () {
            delete photoPending[p];
            renderMenu();
          });
        };
        fr.onerror = function () { delete photoPending[p]; };
        fr.readAsDataURL(blob);
      }).catch(function () { delete photoPending[p]; });
  }

  function linkify(text) {
    return esc(text).replace(/(https?:\/\/[^\s<>"'，。；！？）]+)/g, function (u) {
      return '<a href="' + u + '" rel="noopener">' + u + '</a>';
    });
  }

  function normPrep(p) {
    if (!p) return [];
    if (typeof p === 'string') {
      return p.split('\n').map(function (l) { return l.trim(); }).filter(Boolean).map(function (l) {
        return { name: l, qty: '', price: null };
      });
    }
    if (Array.isArray(p)) {
      return p.map(function (r) {
        if (typeof r === 'string') return { name: r, qty: '', price: null };
        return {
          name: r && r.name ? String(r.name) : '',
          qty: r && r.qty ? String(r.qty) : '',
          price: (r && r.price !== null && r.price !== undefined && r.price !== '') ? Number(r.price) : null
        };
      });
    }
    return [];
  }

  function prepSum(prep) {
    var sum = 0, any = false;
    normPrep(prep).forEach(function (r) {
      if (r.price !== null && isFinite(r.price)) { sum += r.price; any = true; }
    });
    return any ? Math.round(sum * 100) / 100 : null;
  }

  function prepTableHtml(prep) {
    var rows = normPrep(prep);
    if (!rows.length) return '';
    return '<table class="prep-table"><thead><tr><th>名称</th><th>数量</th><th>价格</th></tr></thead><tbody>' +
      rows.map(function (r) {
        return '<tr><td>' + esc(r.name) + '</td><td>' + esc(r.qty) + '</td><td>' +
          (r.price === null ? '' : '¥' + r.price) + '</td></tr>';
      }).join('') +
      '</tbody></table>';
  }

  function prepRowHtml(r) {
    return '<div class="prep-row">' +
      '<input class="p-name" placeholder="名称" value="' + esc(r.name || '') + '">' +
      '<input class="p-qty" placeholder="数量" value="' + esc(r.qty || '') + '">' +
      '<input class="p-price" placeholder="价格" inputmode="decimal" value="' +
      (r.price === null || r.price === undefined ? '' : r.price) + '">' +
      '<button class="p-del" type="button">✕</button>' +
      '</div>';
  }

  function selectedItems() {
    var out = [];
    if (!menu) return out;
    (menu.categories || []).forEach(function (cat) {
      (cat.items || []).forEach(function (it) {
        var q = sel[it.id] || 0;
        if (q > 0) out.push({ id: it.id, name: it.name, price: it.price, qty: q });
      });
    });
    return out;
  }

  function newOrderId() {
    var d = new Date();
    return '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
      pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '-' +
      Math.random().toString(36).slice(2, 6);
  }

  function newDishId() {
    return 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  }

  function isoLocal(d) {
    var off = -d.getTimezoneOffset();
    var sign = off >= 0 ? '+' : '-';
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' +
      pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) +
      sign + pad(Math.floor(Math.abs(off) / 60)) + ':' + pad(Math.abs(off) % 60);
  }

  function fmtTime(s) {
    var d = new Date(s);
    if (isNaN(d.getTime())) return String(s || '');
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function hhmm(d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()); }

  // ---------- 渲染 ----------

  function thumb(it) {
    return it.photo ? '<img class="thumb" src="' + esc(photoSrc(it.photo)) + '" alt="">' : '';
  }

  function renderCatBar() {
    var el = $('#catBar');
    if (!el) return;
    var cats = (menu && menu.categories) ? menu.categories.map(function (c) { return c.name; }) : [];
    if (catFilter && cats.indexOf(catFilter) < 0) catFilter = '';
    var html = '<button data-cat=""' + (catFilter === '' ? ' class="active"' : '') + '>全部</button>';
    cats.forEach(function (c) {
      html += '<button data-cat="' + esc(c) + '"' + (catFilter === c ? ' class="active"' : '') + '>' + esc(c) + '</button>';
    });
    el.innerHTML = html;
  }

  function renderMenu() {
    var el = $('#menuList');
    if (!menu || !menu.categories) { el.innerHTML = '<div class="empty">…</div>'; return; }
    var cats = menu.categories.filter(function (c) { return !catFilter || c.name === catFilter; });
    if (!cats.length) cats = menu.categories;
    el.innerHTML = cats.map(function (cat) {
      return '<section class="cat"><h2>' + esc(cat.name) + '</h2>' +
        (cat.items || []).map(function (it) {
          if (editMode) {
            return '<div class="item">' + thumb(it) +
              '<div class="item-info" data-act="edit" data-id="' + esc(it.id) + '">' +
              '<div class="item-name">' + esc(it.name) + '</div>' +
              '<div class="item-price">¥' + it.price + '</div></div>' +
              '<button class="icon-btn" data-act="edit" data-id="' + esc(it.id) + '">✎</button>' +
              '<button class="icon-btn" data-act="del" data-id="' + esc(it.id) + '">✕</button>' +
              '</div>';
          }
          var q = sel[it.id] || 0;
          return '<div class="item">' + thumb(it) +
            '<div class="item-info" data-act="info" data-id="' + esc(it.id) + '">' +
            '<div class="item-name">' + esc(it.name) + '</div>' +
            '<div class="item-price">¥' + it.price + '</div></div>' +
            '<div class="stepper">' +
            (q > 0 ? '<button data-act="minus" data-id="' + esc(it.id) + '">−</button>' +
              '<span class="qty">' + q + '</span>' : '') +
            '<button class="plus" data-act="plus" data-id="' + esc(it.id) + '">+</button>' +
            '</div></div>';
        }).join('') +
        '</section>';
    }).join('');
    if (menu && menu.categories) {
      menu.categories.forEach(function (c) {
        (c.items || []).forEach(function (it) { if (it.photo) ensurePhoto(it.photo); });
      });
    }
  }

  function renderCheckout() {
    var items = selectedItems();
    var show = items.length > 0 && currentTab === 'menu' && !editMode;
    var bar = $('#checkout');
    bar.classList.toggle('show', show);
    if (!show) return;
    var n = 0, total = 0;
    items.forEach(function (it) { n += it.qty; total += it.price * it.qty; });
    $('#checkoutInfo').textContent = '共 ' + n + ' 份 · ¥' + total + ' ›';
  }

  function starsStatic(o) {
    var r = Number(o.rating) || 0;
    var s = '';
    for (var i = 1; i <= 5; i++) s += '<span class="star' + (i <= r ? ' on' : '') + '">★</span>';
    return '<span class="stars">' + s + '</span>';
  }

  function renderOrders() {
    Object.keys(orderSel).forEach(function (k) { if (!findOrder(k)) delete orderSel[k]; });
    var list = pending.map(function (p) {
      return Object.assign({}, p.order, { _pending: true });
    }).concat(orders);
    list.sort(function (a, b) { return String(b.at || '').localeCompare(String(a.at || '')); });
    var el = $('#orderList');
    if (!list.length) { el.innerHTML = '<div class="empty">暂无订单</div>'; updateOrderSelInfo(); renderStats(); return; }
    el.innerHTML = list.map(function (o) {
      var done = o.status === 'done';
      var picked = !!orderSel[o.id];
      return '<div class="order' + (orderEdit ? ' edit' : '') + (picked ? ' picked' : '') + '" data-id="' + esc(o.id) + '">' +
        '<div class="o-top">' +
        (orderEdit ? '<span class="o-check' + (picked ? ' on' : '') + '">' + (picked ? '✓' : '') + '</span>' : '') +
        '<span class="o-time">' + fmtTime(o.at) + '</span>' +
        (o._pending ? '<span class="badge">待同步</span>' : '') +
        '<span class="o-total">¥' + (o.total || 0) + '</span>' +
        '</div>' +
        '<div class="o-items">' + (o.items || []).map(function (i) {
          return esc(i.name) + ' ×' + i.qty;
        }).join('、') + '</div>' +
        (orderEdit ? '' : '<div class="o-foot">' +
          '<span class="status-btn' + (done ? ' done' : '') + '">' + (done ? '已完成' : '未完成') + '</span>' +
          starsStatic(o) +
          '<button class="o-add" data-act="adddish" data-id="' + esc(o.id) + '">加菜</button>' +
          '<span class="o-chev">›</span>' +
          '</div>') +
        '</div>';
    }).join('');
    updateOrderSelInfo();
    renderStats();
  }

  function renderStats() {
    var el = $('#stats');
    if (!el) return;
    var count = orders.length;
    var amount = 0;
    var earliest = null;
    orders.forEach(function (o) {
      amount += Number(o.total) || 0;
      var d = new Date(o.at);
      if (!isNaN(d.getTime()) && (!earliest || d < earliest)) earliest = d;
    });
    var days = 0;
    if (earliest) {
      var t0 = new Date(earliest.getFullYear(), earliest.getMonth(), earliest.getDate());
      var now = new Date();
      var t1 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      days = Math.max(1, Math.floor((t1 - t0) / 86400000) + 1);
    }
    el.innerHTML = '<div class="stat"><b>' + days + '</b><span>天数</span></div>' +
      '<div class="stat"><b>' + count + '</b><span>单数</span></div>' +
      '<div class="stat"><b>¥' + amount + '</b><span>金额</span></div>';
  }

  function renderMe() {
    if (document.activeElement !== $('#inToken')) $('#inToken').value = cfg.token || '';
    $('#syncInfo').textContent = lastSyncAt ? ('上次同步 ' + lastSyncAt.toLocaleString()) : '';
  }

  function renderAll() {
    renderCatBar();
    renderMenu();
    renderOrders();
    renderStats();
    renderMe();
    renderCheckout();
  }

  function renderPageTitle() {
    $('#pageTitle').textContent = '爱的餐厅';
  }

  // ---------- 弹层 ----------

  function openModal(html) {
    $('#modalBody').innerHTML = html;
    $('#modal').classList.add('show');
  }
  function closeModal() { $('#modal').classList.remove('show'); oTmp = null; oTmpId = null; }

  function openDetail(id) {
    var it = findItem(id);
    if (!it) return;
    var prepHtml = prepTableHtml(it.prep);
    if (!it.photo && !prepHtml && !it.tutorial) {
      toast('这道菜还没有备菜清单和教程');
      return;
    }
    var html = '';
    if (it.photo) html += '<img class="detail-photo" src="' + esc(photoSrc(it.photo)) + '" alt="">';
    html += '<h2>' + esc(it.name) + '</h2><div class="detail-price">¥' + it.price + '</div>';
    if (prepHtml) {
      var psum = prepSum(it.prep);
      html += '<h3>备菜清单</h3>' + prepHtml +
        (psum === null ? '' : '<div class="prep-total">合计 ¥' + psum + '</div>');
    }
    if (it.tutorial) {
      html += '<h3>教程</h3><div class="tut">' + linkify(it.tutorial) + '</div>';
    }
    openModal(html);
  }

  function openEditor(id) {
    if (!cfg.token) {
      toast('先在「设置」里填 GitHub token');
      switchTab('me');
      return;
    }
    var it = id ? findItem(id) : null;
    var cats = (menu ? menu.categories || [] : []).map(function (c) { return c.name; });
    var curCat = cats[0] || '';
    if (it) {
      menu.categories.forEach(function (c) {
        if ((c.items || []).some(function (x) { return x.id === it.id; })) curCat = c.name;
      });
    }
    edClearPhoto = false;

    var html = '<h2>' + (it ? '编辑菜品' : '添加菜品') + '</h2>' +
      '<label>名称<input id="edName" type="text" value="' + esc(it ? it.name : '') + '"></label>' +
      '<label>总价<input id="edPrice" type="number" inputmode="decimal" value="' + (it ? it.price : '') + '"><span id="edPriceNote" class="note"></span></label>' +
      '<label>分类<select id="edCat">' + cats.map(function (c) {
        return '<option' + (c === curCat ? ' selected' : '') + '>' + esc(c) + '</option>';
      }).join('') + '</select></label>' +
      '<label>照片<input id="edPhoto" type="file" accept="image/*"></label>' +
      (it && it.photo ? '<div class="ed-photo"><img src="' + esc(photoSrc(it.photo)) + '" alt="">' +
        '<button id="edPhotoClear" class="linkbtn">删除照片</button></div>' : '') +
      '<div class="prep-edit"><div class="prep-head">备菜清单</div>' +
      '<div class="prep-cols"><span>名称</span><span>数量</span><span>价格</span><span></span></div>' +
      '<div id="prepRows">' + normPrep(it ? it.prep : null).map(prepRowHtml).join('') + '</div>' +
      '<button id="edAddPrep" type="button" class="linkbtn">＋ 添加一行</button></div>' +
      '<label>教程<textarea id="edTut" rows="6">' + esc(it && it.tutorial ? it.tutorial : '') + '</textarea></label>' +
      '<button id="edSave" class="primary">保存</button>';

    openModal(html);

    var prepRows = $('#prepRows');
    prepRows.addEventListener('click', function (e) {
      if (e.target.classList.contains('p-del')) {
        var row = e.target.closest('.prep-row');
        if (row) row.parentNode.removeChild(row);
        recalcEditorPrice();
      }
    });
    prepRows.addEventListener('input', recalcEditorPrice);
    $('#edAddPrep').addEventListener('click', function () {
      prepRows.insertAdjacentHTML('beforeend', prepRowHtml({ name: '', qty: '', price: null }));
    });
    recalcEditorPrice();

    var btnClear = $('#edPhotoClear');
    if (btnClear) {
      btnClear.addEventListener('click', function () {
        edClearPhoto = true;
        btnClear.textContent = '保存后删除';
      });
    }
    $('#edSave').addEventListener('click', function () { saveEditor(it ? it.id : null); });
  }

  function recalcEditorPrice() {
    var sum = 0, any = false;
    Array.prototype.forEach.call(document.querySelectorAll('#prepRows .prep-row'), function (r) {
      var v = r.querySelector('.p-price').value.trim();
      if (v !== '') {
        var n = Number(v);
        if (isFinite(n)) { sum += n; any = true; }
      }
    });
    var note = $('#edPriceNote');
    if (any) {
      $('#edPrice').value = Math.round(sum * 100) / 100;
      if (note) note.textContent = '按备菜清单合计';
    } else if (note) {
      note.textContent = '';
    }
  }

  function compressImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        var max = 1024;
        var w = img.naturalWidth, h = img.naturalHeight;
        if (w >= h && w > max) { h = Math.round(h * max / w); w = max; }
        else if (h > w && h > max) { w = Math.round(w * max / h); h = max; }
        var c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.78));
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('图片读取失败')); };
      img.src = url;
    });
  }

  function uploadPhoto(dishId, dataUrl) {
    var b64 = dataUrl.split(',')[1] || '';
    var path = 'data/photos/' + dishId + '-' + Date.now().toString(36) + '.jpg';
    return gh('/contents/' + path, {
      method: 'PUT',
      body: { message: 'photo ' + dishId, content: b64 }
    }).then(function () { return path; });
  }

  function saveEditor(id) {
    var name = ($('#edName').value || '').trim();
    if (!name) { toast('菜名不能为空'); return; }
    var price = Number($('#edPrice').value);
    if (!isFinite(price) || price < 0) { toast('价格不对'); return; }
    var cat = $('#edCat').value;
    var prep = [];
    Array.prototype.forEach.call(document.querySelectorAll('#prepRows .prep-row'), function (r) {
      var nm = r.querySelector('.p-name').value.trim();
      var qty = r.querySelector('.p-qty').value.trim();
      var pv = r.querySelector('.p-price').value.trim();
      if (!nm && !qty && pv === '') return;
      var pn = pv === '' ? null : Number(pv);
      prep.push({ name: nm, qty: qty, price: (pn === null || isFinite(pn)) ? pn : null });
    });
    var tut = $('#edTut').value;
    var fileInput = $('#edPhoto');
    var file = fileInput && fileInput.files && fileInput.files[0];
    var clearPhoto = edClearPhoto;
    var btn = $('#edSave');
    btn.disabled = true;

    var dishId = id || newDishId();
    var photoStep = file
      ? compressImage(file).then(function (dataUrl) { return uploadPhoto(dishId, dataUrl); })
      : Promise.resolve(null);

    photoStep.then(function (newPhoto) {
      return updateMenu(function (m) {
        var found = null, foundCat = null;
        (m.categories || []).forEach(function (c) {
          (c.items || []).forEach(function (x) { if (x.id === dishId) { found = x; foundCat = c; } });
        });
        if (id) {
          if (!found) throw new Error('菜品不存在（可能已在别处被删）');
          found.name = name;
          found.price = price;
          if (newPhoto) found.photo = newPhoto;
          else if (clearPhoto) delete found.photo;
          found.prep = prep;
          found.tutorial = tut;
          if (foundCat.name !== cat) {
            foundCat.items = foundCat.items.filter(function (x) { return x.id !== dishId; });
            var target = (m.categories || []).filter(function (c) { return c.name === cat; })[0];
            if (!target) { target = { name: cat, items: [] }; m.categories.push(target); }
            target.items.push(found);
          }
        } else {
          var c2 = (m.categories || []).filter(function (c) { return c.name === cat; })[0];
          if (!c2) { c2 = { name: cat, items: [] }; m.categories.push(c2); }
          var obj = { id: dishId, name: name, price: price, prep: prep, tutorial: tut };
          if (newPhoto) obj.photo = newPhoto;
          c2.items.push(obj);
        }
      });
    }).then(function () {
      closeModal();
      toast(id ? '已保存' : '已添加');
    }).catch(function (e) {
      btn.disabled = false;
      toast('保存失败 · ' + e.message);
    });
  }

  function deleteDish(id) {
    var it = findItem(id);
    if (!it) return;
    if (!cfg.token) { toast('先在「设置」里填 GitHub token'); return; }
    openModal('<h2>删除「' + esc(it.name) + '」？</h2>' +
      '<button id="delYes" class="primary">删除</button>');
    $('#delYes').addEventListener('click', function () {
      var btn = $('#delYes');
      btn.disabled = true;
      updateMenu(function (m) {
        (m.categories || []).forEach(function (c) {
          if (c.items) c.items = c.items.filter(function (x) { return x.id !== id; });
        });
      }).then(function () {
        delete sel[id];
        closeModal();
        renderAll();
        toast('已删除');
      }).catch(function (e) {
        btn.disabled = false;
        toast('删除失败 · ' + e.message);
      });
    });
  }

  // ---------- 交互 ----------

  function findOrder(id) {
    for (var i = 0; i < orders.length; i++) if (orders[i].id === id) return orders[i];
    for (var j = 0; j < pending.length; j++) if (pending[j].order.id === id) return pending[j].order;
    return null;
  }

  function updateOrder(id, patch) {
    var p = pending.filter(function (x) { return x.order.id === id; })[0];
    if (p) {
      Object.assign(p.order, patch);
      p.content = JSON.stringify(p.order);
      lsSet(K.pending, pending);
      renderOrders();
      return Promise.resolve(p.order);
    }
    var o = orders.filter(function (x) { return x.id === id; })[0];
    if (!o) return Promise.reject(new Error('订单不存在'));
    var path = 'data/orders/' + id + '.json';
    return gh('/contents/' + path).then(function (j) {
      var latest = JSON.parse(b64dec(j.content));
      Object.assign(latest, patch);
      return putFile(path, JSON.stringify(latest), 'update order ' + id, j.sha).then(function () {
        Object.assign(o, latest);
        lsSet(K.orders, orders);
        renderOrders();
        return latest;
      });
    });
  }

  function onOrderClick(e) {
    var card = e.target.closest('.order');
    if (!card || !card.dataset.id) return;
    var id = card.dataset.id;
    if (orderEdit) {
      if (orderSel[id]) delete orderSel[id]; else orderSel[id] = true;
      renderOrders();
      return;
    }
    if (e.target.closest('button[data-act="adddish"]')) {
      openOrderDishes(id);
      return;
    }
    openOrderModal(id);
  }

  function findMenuItemByName(name) {
    if (!menu || !menu.categories) return null;
    for (var i = 0; i < menu.categories.length; i++) {
      var items = menu.categories[i].items || [];
      for (var j = 0; j < items.length; j++) if (items[j].name === name) return items[j];
    }
    return null;
  }

  function odPriceOf(name) {
    var mi = findMenuItemByName(name);
    if (mi) return Number(mi.price) || 0;
    var o = findOrder(odId);
    var found = null;
    ((o && o.items) || []).forEach(function (i) { if (i.name === name) found = i; });
    return found ? (Number(found.price) || 0) : 0;
  }

  function odTotal() {
    var total = 0;
    Object.keys(odQty).forEach(function (name) {
      var q = odQty[name] || 0;
      if (q > 0) total += odPriceOf(name) * q;
    });
    return total;
  }

  function odRowsHtml() {
    var html = '';
    (menu && menu.categories || []).forEach(function (cat) {
      html += '<div class="od-cat">' + esc(cat.name) + '</div>';
      (cat.items || []).forEach(function (it) {
        var q = odQty[it.name] || 0;
        html += '<div class="sel-row">' +
          '<span class="sel-name">' + esc(it.name) + '</span>' +
          '<span class="sel-price">¥' + it.price + '</span>' +
          '<div class="stepper">' +
          (q > 0 ? '<button data-oact="minus" data-name="' + esc(it.name) + '">−</button>' +
            '<span class="qty">' + q + '</span>' : '') +
          '<button class="plus" data-oact="plus" data-name="' + esc(it.name) + '">+</button>' +
          '</div></div>';
      });
    });
    // 订单里有、菜单里已没有的菜
    var o = findOrder(odId);
    ((o && o.items) || []).forEach(function (it) {
      if (findMenuItemByName(it.name)) return;
      var q = odQty[it.name] || 0;
      if (q <= 0) return;
      html += '<div class="sel-row">' +
        '<span class="sel-name">' + esc(it.name) + '</span>' +
        '<span class="sel-price">¥' + it.price + '</span>' +
        '<div class="stepper">' +
        '<button data-oact="minus" data-name="' + esc(it.name) + '">−</button>' +
        '<span class="qty">' + q + '</span>' +
        '<button class="plus" data-oact="plus" data-name="' + esc(it.name) + '">+</button>' +
        '</div></div>';
    });
    return html;
  }

  function renderOrderDishes() {
    var card = document.querySelector('.modal-card');
    var st = card ? card.scrollTop : 0;
    openModal('<h2>加菜 / 退菜</h2>' +
      '<div class="od-list">' + odRowsHtml() + '</div>' +
      '<div class="od-total">合计 ¥' + odTotal() + '</div>' +
      '<button id="odSubmit" class="primary">提交</button>');
    var c2 = document.querySelector('.modal-card');
    if (c2) c2.scrollTop = st;
  }

  function openOrderDishes(id) {
    var o = findOrder(id);
    if (!o) return;
    if (!cfg.token) { toast('先在「设置」里填 GitHub token'); return; }
    odId = id;
    odQty = {};
    (o.items || []).forEach(function (i) { odQty[i.name] = i.qty; });
    renderOrderDishes();
  }

  function submitOrderDishes() {
    var id = odId;
    var o = findOrder(id);
    if (!o) { closeModal(); return; }
    var items = [];
    var total = 0;
    (menu && menu.categories || []).forEach(function (cat) {
      (cat.items || []).forEach(function (it) {
        var q = odQty[it.name] || 0;
        if (q > 0) { items.push({ name: it.name, price: it.price, qty: q }); total += it.price * q; }
      });
    });
    (o.items || []).forEach(function (it) {
      if (findMenuItemByName(it.name)) return;
      var q = odQty[it.name] || 0;
      if (q > 0) { items.push({ name: it.name, price: it.price, qty: q }); total += it.price * q; }
    });
    if (!items.length) { toast('至少要有一道菜'); return; }
    if (JSON.stringify(items) === JSON.stringify(o.items || []) && total === (o.total || 0)) {
      closeModal();
      return;
    }
    var btn = $('#odSubmit');
    if (btn) btn.disabled = true;
    var prevItems = (o.items || []).slice();
    var prevTotal = o.total;
    o.items = items;
    o.total = total;
    renderOrders();
    updateOrder(id, { items: items, total: total }).then(function () {
      closeModal();
      toast('已更新');
    }).catch(function (err) {
      o.items = prevItems;
      o.total = prevTotal;
      renderOrders();
      if (btn) btn.disabled = false;
      toast('保存失败 · ' + err.message);
    });
  }

  function openOrderModal(id) {
    var o = findOrder(id);
    if (!o) return;
    if (!cfg.token) { toast('先在「设置」里填 GitHub token'); return; }
    oTmpId = id;
    oTmp = { status: o.status === 'done' ? 'done' : 'open', rating: Number(o.rating) || 0 };
    var html = '<h2>' + fmtTime(o.at) + ' · ¥' + (o.total || 0) + '</h2>' +
      '<div class="o-items">' + (o.items || []).map(function (i) {
        return esc(i.name) + ' ×' + i.qty;
      }).join('、') + '</div>' +
      '<div class="field-label">状态</div>' +
      '<div class="seg">' +
      '<button class="seg-btn' + (oTmp.status === 'open' ? ' on' : '') + '" data-status="open">未完成</button>' +
      '<button class="seg-btn' + (oTmp.status === 'done' ? ' on' : '') + '" data-status="done">已完成</button>' +
      '</div>' +
      '<div class="field-label">评价</div>' +
      '<div class="stars big" id="oStars">' +
      [1, 2, 3, 4, 5].map(function (n) {
        return '<button class="star' + (n <= oTmp.rating ? ' on' : '') + '" data-v="' + n + '">★</button>';
      }).join('') +
      '</div>' +
      '<button id="oSubmit" class="primary">提交</button>';
    openModal(html);
  }

  function openCheckoutSheet() {
    var items = selectedItems();
    if (!items.length) return;
    var total = 0, n = 0;
    items.forEach(function (i) { total += i.price * i.qty; n += i.qty; });
    var rows = items.map(function (it) {
      return '<div class="sel-row">' +
        '<span class="sel-name">' + esc(it.name) + '</span>' +
        '<span class="sel-price">¥' + (it.price * it.qty) + '</span>' +
        '<div class="stepper">' +
        '<button data-sact="minus" data-id="' + esc(it.id) + '">−</button>' +
        '<span class="qty">' + it.qty + '</span>' +
        '<button class="plus" data-sact="plus" data-id="' + esc(it.id) + '">+</button>' +
        '</div></div>';
    }).join('');
    openModal('<h2>已选 ' + n + ' 份 · ¥' + total + '</h2>' +
      '<div class="sel-list">' + rows + '</div>' +
      '<button id="selClear" class="linkbtn">清空</button>' +
      '<button id="selSubmit" class="primary">提交订单</button>');
  }

  function onModalBodyClick(e) {
    var ob = e.target.closest('button[data-oact]');
    if (ob) {
      var onm = ob.dataset.name;
      if (ob.dataset.oact === 'plus') odQty[onm] = (odQty[onm] || 0) + 1;
      else { odQty[onm] = (odQty[onm] || 0) - 1; if (odQty[onm] <= 0) delete odQty[onm]; }
      renderOrderDishes();
      return;
    }
    if (e.target.id === 'odSubmit') { submitOrderDishes(); return; }
    var sb = e.target.closest('button[data-sact]');
    if (sb) {
      var sid = sb.dataset.id;
      if (sb.dataset.sact === 'plus') sel[sid] = (sel[sid] || 0) + 1;
      else { sel[sid] = (sel[sid] || 0) - 1; if (sel[sid] <= 0) delete sel[sid]; }
      renderMenu();
      renderCheckout();
      if (!selectedItems().length) { closeModal(); return; }
      openCheckoutSheet();
      return;
    }
    if (e.target.id === 'selClear') {
      sel = {};
      renderMenu();
      renderCheckout();
      closeModal();
      return;
    }
    if (e.target.id === 'selSubmit') {
      closeModal();
      submitOrder();
      return;
    }
    if (!oTmp) return;
    var seg = e.target.closest('.seg-btn');
    if (seg) {
      oTmp.status = seg.dataset.status;
      Array.prototype.forEach.call(document.querySelectorAll('.seg-btn'), function (b) {
        b.classList.toggle('on', b.dataset.status === oTmp.status);
      });
      return;
    }
    var st = e.target.closest('#oStars .star');
    if (st) {
      var v = Number(st.dataset.v);
      oTmp.rating = oTmp.rating === v ? 0 : v;
      Array.prototype.forEach.call(document.querySelectorAll('#oStars .star'), function (b) {
        b.classList.toggle('on', Number(b.dataset.v) <= oTmp.rating);
      });
      return;
    }
    if (e.target.closest('#oSubmit')) submitOrderModal();
  }

  function submitOrderModal() {
    var id = oTmpId;
    var o = findOrder(id);
    if (!o || !oTmp) { closeModal(); return; }
    var curStatus = o.status === 'done' ? 'done' : 'open';
    var curRating = Number(o.rating) || 0;
    var patch = {};
    if (oTmp.status !== curStatus) patch.status = oTmp.status;
    if (oTmp.rating !== curRating) patch.rating = oTmp.rating;
    if (!Object.keys(patch).length) { closeModal(); return; }
    var btn = $('#oSubmit');
    if (btn) btn.disabled = true;
    if (patch.status !== undefined) o.status = patch.status;
    if (patch.rating !== undefined) o.rating = patch.rating;
    renderOrders();
    updateOrder(id, patch).then(function () {
      closeModal();
      toast('已保存');
    }).catch(function (err) {
      o.status = curStatus;
      o.rating = curRating;
      renderOrders();
      if (btn) btn.disabled = false;
      toast('保存失败 · ' + err.message);
    });
  }

  function selectedOrderIds() {
    var ids = [];
    orders.forEach(function (o) { if (orderSel[o.id]) ids.push(o.id); });
    pending.forEach(function (p) { if (orderSel[p.order.id]) ids.push(p.order.id); });
    return ids;
  }

  function updateOrderSelInfo() {
    var n = selectedOrderIds().length;
    var info = $('#orderSelInfo');
    if (info) info.textContent = '已选 ' + n + ' 单';
    var btn = $('#btnOrderDelete');
    if (btn) btn.disabled = n === 0;
  }

  function toggleOrderEdit() {
    if (!orderEdit && !cfg.token) { toast('先在「设置」里填 GitHub token'); switchTab('me'); return; }
    orderEdit = !orderEdit;
    orderSel = {};
    $('#btnOrderEdit').textContent = orderEdit ? '完成' : '编辑';
    $('#orderActions').classList.toggle('show', orderEdit && currentTab === 'orders');
    renderOrders();
  }

  function deleteOrder(id) {
    var pi = -1;
    pending.forEach(function (x, i) { if (x.order.id === id) pi = i; });
    if (pi >= 0) {
      pending.splice(pi, 1);
      lsSet(K.pending, pending);
      return Promise.resolve();
    }
    var path = 'data/orders/' + id + '.json';
    return gh('/contents/' + path).then(function (j) {
      return gh('/contents/' + path, { method: 'DELETE', body: { message: 'delete order ' + id, sha: j.sha } });
    }).then(function () {
      orders = orders.filter(function (x) { return x.id !== id; });
      lsSet(K.orders, orders);
    });
  }

  function doDeleteOrders(ids) {
    var btn = $('#delOrdersYes');
    if (btn) btn.disabled = true;
    var failed = 0;
    var chain = Promise.resolve();
    ids.forEach(function (id) {
      chain = chain.then(function () {
        return deleteOrder(id).catch(function () { failed++; });
      });
    });
    chain.then(function () {
      closeModal();
      orderSel = {};
      renderOrders();
      toast(failed ? ('有 ' + failed + ' 单删除失败') : ('已删除 ' + ids.length + ' 单'));
    });
  }

  function askDeleteOrders() {
    var ids = selectedOrderIds();
    if (!ids.length) return;
    var lines = ids.map(function (id) {
      var o = findOrder(id);
      if (!o) return '';
      return '<div>' + fmtTime(o.at) + ' · ¥' + (o.total || 0) + ' · ' +
        (o.items || []).map(function (i) { return esc(i.name) + '×' + i.qty; }).join('、') + '</div>';
    }).join('');
    openModal('<h2>删除 ' + ids.length + ' 张订单？</h2>' +
      '<div class="del-list">' + lines + '</div>' +
      '<button id="delOrdersYes" class="primary">确认删除</button>');
    $('#delOrdersYes').addEventListener('click', function () { doDeleteOrders(ids); });
  }

  function switchTab(name) {
    currentTab = name;
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      t.classList.toggle('active', t.id === 'tab-' + name);
    });
    Array.prototype.forEach.call(document.querySelectorAll('#tabbar button'), function (b) {
      b.classList.toggle('active', b.dataset.tab === name);
    });
    renderPageTitle();
    renderCheckout();
    $('#orderActions').classList.toggle('show', orderEdit && name === 'orders');
  }

  function toast(msg) {
    var el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }

  function toggleEdit() {
    if (!editMode && !cfg.token) {
      toast('先在「设置」里填 GitHub token');
      switchTab('me');
      return;
    }
    editMode = !editMode;
    $('#btnEdit').textContent = editMode ? '完成' : '编辑';
    $('#btnAddDish').style.display = editMode ? '' : 'none';
    renderMenu();
    renderCheckout();
  }

  function submitOrder() {
    if (!cfg.token) {
      toast('先在「设置」里填 GitHub token');
      switchTab('me');
      return;
    }
    var items = selectedItems();
    if (!items.length) return;
    var total = items.reduce(function (s, i) { return s + i.price * i.qty; }, 0);
    items = items.map(function (i) { return { name: i.name, price: i.price, qty: i.qty }; });
    var now = new Date();
    var order = {
      v: 1,
      id: newOrderId(),
      at: isoLocal(now),
      items: items,
      total: total,
      status: 'open',
      rating: 0
    };
    var path = 'data/orders/' + order.id + '.json';
    var text = JSON.stringify(order);
    var btn = $('#btnSubmit');
    btn.disabled = true;

    putFile(path, text, 'order ' + order.id).then(function () {
      orders.unshift(order);
      orders.sort(function (a, b) { return String(b.at || '').localeCompare(String(a.at || '')); });
      lsSet(K.orders, orders);
      sel = {};
      btn.disabled = false;
      renderAll();
      toast('已提交');
      switchTab('orders');
    }).catch(function (e) {
      btn.disabled = false;
      if (e.status) { toast('提交失败 · ' + e.message); return; }
      pending.push({ path: path, content: text, order: order });
      lsSet(K.pending, pending);
      sel = {};
      renderAll();
      toast('没连上，已存本地，联网后自动同步');
    });
  }

  function saveCfg() {
    cfg.token = $('#inToken').value.trim();
    lsSet(K.cfg, cfg);
    toast('已保存');
    syncNow();
  }

  function onMenuClick(e) {
    var el = e.target.closest('[data-act]');
    if (!el) return;
    var act = el.dataset.act;
    var id = el.dataset.id;
    if (act === 'plus') {
      sel[id] = (sel[id] || 0) + 1;
      renderMenu(); renderCheckout();
    } else if (act === 'minus') {
      sel[id] = (sel[id] || 0) - 1;
      if (sel[id] <= 0) delete sel[id];
      renderMenu(); renderCheckout();
    } else if (act === 'info') {
      openDetail(id);
    } else if (act === 'edit') {
      openEditor(id);
    } else if (act === 'del') {
      deleteDish(id);
    }
  }

  // ---------- 启动 ----------

  $('#tabbar').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-tab]');
    if (b) switchTab(b.dataset.tab);
  });
  $('#menuList').addEventListener('click', onMenuClick);
  $('#orderList').addEventListener('click', onOrderClick);
  $('#catBar').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-cat]');
    if (!b) return;
    catFilter = b.dataset.cat;
    renderCatBar();
    renderMenu();
  });
  $('#btnSubmit').addEventListener('click', submitOrder);
  $('#checkoutInfo').addEventListener('click', openCheckoutSheet);
  $('#btnSync').addEventListener('click', function () { syncNow(); });
  $('#btnSaveCfg').addEventListener('click', saveCfg);
  $('#btnOrderEdit').addEventListener('click', toggleOrderEdit);
  $('#btnOrderDelete').addEventListener('click', askDeleteOrders);
  $('#btnEdit').addEventListener('click', toggleEdit);
  $('#btnAddDish').addEventListener('click', function () { openEditor(null); });
  $('#modal').addEventListener('click', function (e) {
    if (e.target.id === 'modal' || e.target.id === 'modalClose') closeModal();
  });
  $('#modalBody').addEventListener('click', onModalBodyClick);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) syncNow();
  });
  setInterval(function () { if (!document.hidden) syncNow(); }, 300000);

  renderAll();
  photoCacheLoad().then(function () { renderMenu(); });
  if (!menu) {
    fetchT('data/menu.json?t=' + Date.now(), {}, 8000).then(function (r) { return r.json(); }).then(function (m) {
      if (!menu && m && m.categories) { menu = m; lsSet(K.menu, m); renderAll(); }
    }).catch(function () {});
  }
  syncNow();
})();
