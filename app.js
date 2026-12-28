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

  var cfg = Object.assign({ token: '' }, lsGet(K.cfg, {}));
  var menu = lsGet(K.menu, null);
  var orders = lsGet(K.orders, []);
  var pending = lsGet(K.pending, []);
  var sel = {};
  var currentTab = 'menu';
  var syncing = false;
  var lastSyncAt = null;
  var toastTimer = null;
  var editMode = false;
  var edClearPhoto = false;
  var catFilter = '';
  var orderEdit = false;
  var orderSel = {};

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
        else if (/Bad credentials/i.test(msg)) msg = 'token 无效或已过期，请到「我的」更新';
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
    return it.photo ? '<img class="thumb" src="' + esc(photoUrl(it.photo)) + '" alt="">' : '';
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
  }

  function renderCheckout() {
    var items = selectedItems();
    var show = items.length > 0 && currentTab === 'menu' && !editMode;
    var bar = $('#checkout');
    bar.classList.toggle('show', show);
    if (!show) return;
    var n = 0, total = 0;
    items.forEach(function (it) { n += it.qty; total += it.price * it.qty; });
    $('#checkoutInfo').textContent = '共 ' + n + ' 份 · ¥' + total;
  }

  function starsHtml(o) {
    var r = Number(o.rating) || 0;
    var s = '';
    for (var i = 1; i <= 5; i++) {
      s += '<button class="star' + (i <= r ? ' on' : '') + '" data-act="rate" data-id="' + esc(o.id) +
        '" data-v="' + i + '">★</button>';
    }
    return '<div class="stars">' + s + '</div>';
  }

  function renderOrders() {
    Object.keys(orderSel).forEach(function (k) { if (!findOrder(k)) delete orderSel[k]; });
    var list = pending.map(function (p) {
      return Object.assign({}, p.order, { _pending: true });
    }).concat(orders);
    list.sort(function (a, b) { return String(b.at || '').localeCompare(String(a.at || '')); });
    var el = $('#orderList');
    if (!list.length) { el.innerHTML = '<div class="empty">暂无订单</div>'; updateOrderSelInfo(); return; }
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
          '<button class="status-btn' + (done ? ' done' : '') + '" data-act="status" data-id="' + esc(o.id) + '">' +
          (done ? '已完成' : '未完成') + '</button>' +
          starsHtml(o) +
          '</div>') +
        '</div>';
    }).join('');
    updateOrderSelInfo();
  }

  function renderMe() {
    if (document.activeElement !== $('#inToken')) $('#inToken').value = cfg.token || '';
    $('#syncInfo').textContent = lastSyncAt ? ('上次同步 ' + lastSyncAt.toLocaleString()) : '';
  }

  function renderAll() {
    renderCatBar();
    renderMenu();
    renderOrders();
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
  function closeModal() { $('#modal').classList.remove('show'); }

  function openDetail(id) {
    var it = findItem(id);
    if (!it) return;
    var prepHtml = prepTableHtml(it.prep);
    if (!it.photo && !prepHtml && !it.tutorial) {
      toast('这道菜还没有备菜清单和教程');
      return;
    }
    var html = '';
    if (it.photo) html += '<img class="detail-photo" src="' + esc(photoUrl(it.photo)) + '" alt="">';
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
      toast('先在「我的」里填 GitHub token');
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
      (it && it.photo ? '<div class="ed-photo"><img src="' + esc(photoUrl(it.photo)) + '" alt="">' +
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
    if (!cfg.token) { toast('先在「我的」里填 GitHub token'); return; }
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
    if (orderEdit) {
      var card = e.target.closest('.order');
      if (!card || !card.dataset.id) return;
      var cid = card.dataset.id;
      if (orderSel[cid]) delete orderSel[cid]; else orderSel[cid] = true;
      renderOrders();
      return;
    }
    var b = e.target.closest('button[data-act]');
    if (!b) return;
    var id = b.dataset.id;
    if (!cfg.token) { toast('先在「我的」里填 GitHub token'); return; }
    var o = findOrder(id);
    if (!o) return;
    if (b.dataset.act === 'status') {
      var prevStatus = o.status;
      var next = prevStatus === 'done' ? 'open' : 'done';
      o.status = next;
      renderOrders();
      updateOrder(id, { status: next }).then(function () {
        toast(next === 'done' ? '已完成' : '未完成');
      }).catch(function (err) {
        o.status = prevStatus; renderOrders();
        toast('改不了 · ' + err.message);
      });
    } else if (b.dataset.act === 'rate') {
      var v = Number(b.dataset.v);
      var prevRating = Number(o.rating) || 0;
      var nv = prevRating === v ? 0 : v;
      o.rating = nv;
      renderOrders();
      updateOrder(id, { rating: nv }).catch(function (err) {
        o.rating = prevRating; renderOrders();
        toast('改不了 · ' + err.message);
      });
    }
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
    if (!orderEdit && !cfg.token) { toast('先在「我的」里填 GitHub token'); switchTab('me'); return; }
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
      toast('先在「我的」里填 GitHub token');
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
  $('#btnSync').addEventListener('click', function () { syncNow(); });
  $('#btnSaveCfg').addEventListener('click', saveCfg);
  $('#btnOrderEdit').addEventListener('click', toggleOrderEdit);
  $('#btnOrderDelete').addEventListener('click', askDeleteOrders);
  $('#btnEdit').addEventListener('click', toggleEdit);
  $('#btnAddDish').addEventListener('click', function () { openEditor(null); });
  $('#modal').addEventListener('click', function (e) {
    if (e.target.id === 'modal' || e.target.id === 'modalClose') closeModal();
  });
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
