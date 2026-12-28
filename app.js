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

  var cfg = Object.assign({ name: '', token: '' }, lsGet(K.cfg, {}));
  var menu = lsGet(K.menu, null);
  var orders = lsGet(K.orders, []);
  var pending = lsGet(K.pending, []);
  var sel = {};
  var menuSha = null;
  var currentTab = 'menu';
  var syncing = false;
  var lastSyncAt = null;
  var toastTimer = null;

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
    return fetch(API + path, init).then(function (r) {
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

  function putFile(path, text, message, sha) {
    var body = { message: message, content: b64enc(text) };
    if (sha) body.sha = sha;
    return gh('/contents/' + path, { method: 'PUT', body: body });
  }

  function pullMenu() {
    return fetch(RAW + '/data/menu.json?t=' + Date.now(), { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('菜单读取失败 HTTP ' + r.status);
      return r.json();
    }).then(function (m) {
      menu = m;
      menuSha = null;
      lsSet(K.menu, m);
    });
  }

  function pullOrders() {
    return gh('/contents/data/orders').then(function (list) {
      var files = (list || []).filter(function (f) { return f.type === 'file' && /\.json$/.test(f.name); });
      return Promise.all(files.map(function (f) {
        return fetch(f.download_url + '?t=' + Date.now(), { cache: 'no-store' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .catch(function () { return null; });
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
        return putFile(p.path, p.content, 'order ' + p.order.id + ' by ' + p.order.by)
          .catch(function () { left.push(p); });
      });
    });
    return chain.then(function () {
      pending = left;
      lsSet(K.pending, pending);
    });
  }

  function syncNow() {
    if (syncing) return;
    syncing = true;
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
        if (/rate limit/i.test(msg)) msg = 'GitHub 限流，稍后再试或到「我的」填 token';
        else if (!e.status) msg = '网络不可用，显示本地数据';
        setSync('同步失败 · ' + msg);
      })
      .then(function () { syncing = false; });
  }

  function setSync(text) { $('#syncState').textContent = text; }

  // ---------- 数据 ----------

  function selectedItems() {
    var out = [];
    if (!menu) return out;
    (menu.categories || []).forEach(function (cat) {
      (cat.items || []).forEach(function (it) {
        var q = sel[it.id] || 0;
        if (q > 0) out.push({ name: it.name, price: it.price, qty: q });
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

  function renderMenu() {
    var el = $('#menuList');
    if (!menu || !menu.categories) { el.innerHTML = '<div class="empty">…</div>'; return; }
    el.innerHTML = menu.categories.map(function (cat) {
      return '<section class="cat"><h2>' + esc(cat.name) + '</h2>' +
        (cat.items || []).map(function (it) {
          var q = sel[it.id] || 0;
          return '<div class="item">' +
            '<div class="item-info"><div class="item-name">' + esc(it.name) + '</div>' +
            '<div class="item-price">¥' + it.price + '</div></div>' +
            '<div class="stepper">' +
            (q > 0 ? '<button data-act="minus" data-id="' + esc(it.id) + '">−</button>' +
              '<span class="qty">' + q + '</span>' : '') +
            '<button class="plus" data-act="plus" data-id="' + esc(it.id) + '">+</button>' +
            '</div></div>';
        }).join('') +
        '</section>';
    }).join('');
  }

  function renderCheckout() {
    var items = selectedItems();
    var show = items.length > 0 && currentTab === 'menu';
    var bar = $('#checkout');
    bar.classList.toggle('show', show);
    if (!show) return;
    var n = 0, total = 0;
    items.forEach(function (it) { n += it.qty; total += it.price * it.qty; });
    $('#checkoutInfo').textContent = '共 ' + n + ' 份 · ¥' + total;
  }

  function renderOrders() {
    var list = pending.map(function (p) {
      return Object.assign({}, p.order, { _pending: true });
    }).concat(orders);
    list.sort(function (a, b) { return String(b.at || '').localeCompare(String(a.at || '')); });
    var el = $('#orderList');
    if (!list.length) { el.innerHTML = '<div class="empty">暂无订单</div>'; return; }
    el.innerHTML = list.map(function (o) {
      return '<div class="order">' +
        '<div class="o-top">' +
        '<span class="o-by">' + esc(o.by || '') + '</span>' +
        '<span class="o-time">' + fmtTime(o.at) + '</span>' +
        (o._pending ? '<span class="badge">待同步</span>' : '') +
        '<span class="o-total">¥' + (o.total || 0) + '</span>' +
        '</div>' +
        '<div class="o-items">' + (o.items || []).map(function (i) {
          return esc(i.name) + ' ×' + i.qty;
        }).join('、') + '</div>' +
        '</div>';
    }).join('');
  }

  function renderMe() {
    $('#inName').value = cfg.name || '';
    $('#inToken').value = cfg.token || '';
    var ta = $('#inMenu');
    if (document.activeElement !== ta) ta.value = menu ? JSON.stringify(menu, null, 2) : '';
    $('#syncInfo').textContent = lastSyncAt ? ('上次同步 ' + lastSyncAt.toLocaleString()) : '';
  }

  function renderAll() {
    renderMenu();
    renderOrders();
    renderMe();
    renderCheckout();
  }

  function renderPageTitle() {
    $('#pageTitle').textContent = ({ menu: '点菜', orders: '订单', me: '我的' })[currentTab] || '点菜';
  }

  // ---------- 交互 ----------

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
  }

  function toast(msg) {
    var el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }

  function submitOrder() {
    if (!cfg.token) {
      toast('先在「我的」里填 GitHub token');
      switchTab('me');
      return;
    }
    var items = selectedItems();
    if (!items.length) return;
    var total = items.reduce(function (s, i) { return s + i.price * i.qty; }, 0);
    var now = new Date();
    var order = {
      v: 1,
      id: newOrderId(),
      at: isoLocal(now),
      by: cfg.name || '我',
      items: items,
      total: total
    };
    var path = 'data/orders/' + order.id + '.json';
    var text = JSON.stringify(order);
    var btn = $('#btnSubmit');
    btn.disabled = true;

    putFile(path, text, 'order ' + order.id + ' by ' + order.by).then(function () {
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
    cfg.name = $('#inName').value.trim();
    cfg.token = $('#inToken').value.trim();
    lsSet(K.cfg, cfg);
    toast('已保存');
    syncNow();
  }

  function saveMenu() {
    var text = $('#inMenu').value;
    var parsed;
    try { parsed = JSON.parse(text); } catch (e) { toast('JSON 格式不对'); return; }
    if (!parsed || !Array.isArray(parsed.categories)) { toast('菜单少了 categories'); return; }
    var run = menuSha ? Promise.resolve(menuSha) : gh('/contents/data/menu.json').then(function (j) { return j.sha; });
    run.then(function (sha) {
      return putFile('data/menu.json', text, 'update menu', sha);
    }).then(function (j) {
      menu = parsed;
      menuSha = j.content && j.content.sha ? j.content.sha : null;
      lsSet(K.menu, menu);
      renderAll();
      toast('菜单已保存');
    }).catch(function (e) { toast('保存失败 · ' + e.message); });
  }

  function onMenuClick(e) {
    var b = e.target.closest('button[data-act]');
    if (!b) return;
    var id = b.dataset.id;
    if (b.dataset.act === 'plus') {
      sel[id] = (sel[id] || 0) + 1;
    } else {
      sel[id] = (sel[id] || 0) - 1;
      if (sel[id] <= 0) delete sel[id];
    }
    renderMenu();
    renderCheckout();
  }

  // ---------- 启动 ----------

  $('#tabbar').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-tab]');
    if (b) switchTab(b.dataset.tab);
  });
  $('#menuList').addEventListener('click', onMenuClick);
  $('#btnSubmit').addEventListener('click', submitOrder);
  $('#btnSync').addEventListener('click', function () { syncNow(); });
  $('#btnSaveCfg').addEventListener('click', saveCfg);
  $('#btnSaveMenu').addEventListener('click', saveMenu);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) syncNow();
  });
  setInterval(function () { if (!document.hidden) syncNow(); }, 300000);

  renderAll();
  if (!menu) {
    fetch('data/menu.json?t=' + Date.now()).then(function (r) { return r.json(); }).then(function (m) {
      if (!menu && m && m.categories) { menu = m; lsSet(K.menu, m); renderAll(); }
    }).catch(function () {});
  }
  syncNow();
})();
