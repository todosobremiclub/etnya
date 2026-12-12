// auth-fetch.js — se carga primero en todas las páginas del panel (menos login.html).
//
// 1) A cada pedido al propio servidor le agrega el token del panel
//    (Authorization: Bearer ...), salvo que la página ya lo haya puesto.
//    Así todas las páginas funcionan con las rutas protegidas sin tener
//    que tocar cada fetch.
// 2) Si el servidor responde 401 (sesión vencida o inválida), borra la
//    sesión y vuelve al login.
// 3) Expone esc(texto): escapa HTML para mostrar datos con innerHTML de
//    forma segura.
(function () {
  if (window.__etnyaAuthFetch) return;
  window.__etnyaAuthFetch = true;

  var LOGIN = 'login.html';

  // Sin sesión: directo al login
  if (localStorage.getItem('etnya_login') !== 'ok' || !localStorage.getItem('etnya_token')) {
    location.replace(LOGIN);
    return;
  }

  function mismoOrigen(url) {
    try { return new URL(url, location.href).origin === location.origin; }
    catch (e) { return false; }
  }

  var fetchOriginal = window.fetch.bind(window);
  var redirigiendo = false;

  window.fetch = function (input, init) {
    var url = (typeof input === 'string') ? input : (input && input.url) || String(input);
    var propio = mismoOrigen(url);
    init = init || {};

    if (propio) {
      var token = localStorage.getItem('etnya_token') || '';
      var headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
      if (token && !headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + token);
      init = Object.assign({}, init, { headers: headers });
    }

    return fetchOriginal(input, init).then(function (res) {
      if (propio && res.status === 401 && !redirigiendo) {
        redirigiendo = true;
        localStorage.removeItem('etnya_login');
        localStorage.removeItem('etnya_token');
        localStorage.removeItem('etnya_role');
        alert('Tu sesión expiró. Iniciá sesión nuevamente.');
        location.replace(LOGIN);
      }
      return res;
    });
  };

  // Para pasar un texto como argumento dentro de onclick="..." sin que
  // pueda cortar el atributo ni inyectar código.
  window.jsArg = function (v) {
    return window.esc(JSON.stringify(v == null ? '' : String(v)));
  };

  window.esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"'`]/g, function (m) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[m];
    });
  };
})();
