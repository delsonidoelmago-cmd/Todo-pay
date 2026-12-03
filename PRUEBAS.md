# PRUEBAS LOCALES — Todo pay, Plataforma de Links de Pago (versión externa)

Pruebas reales ejecutadas en esta máquina (Node v24.22.1) el 2026-12-03,
arrancando el servidor con `node server.js` y probando con `curl`.
Sin credenciales reales de PayPal de Julio: no se usó ninguna.

## Entorno 1 — SIN credenciales de PayPal (puerto 3100)

Variables: `BUSINESS_NAME="Todo pay"`, `ADMIN_USER=admin`, contraseña de prueba local,
`PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET` vacíos.

| Prueba | Resultado |
|---|---|
| Página raíz `/` | ✅ HTTP 200 |
| Login con contraseña incorrecta | ✅ Rechazado (redirige a login con error) |
| Login correcto | ✅ Sesión creada (cookie firmada, HttpOnly) |
| API sin sesión (`GET /api/links`) | ✅ HTTP 401 |
| Crear enlace por API (`POST /api/links`, USD 25.00, "Servicio de prueba") | ✅ Creado; URL pública devuelta: `http://localhost:3100/pagar/US1DD9Z7aRIsopQ5n_EWw1bK` |
| Página de pago `GET /pagar/:token` | ✅ HTTP 200; renderiza **Todo pay**, **Servicio de prueba** y **USD 25.00** |
| Aviso honesto sin credenciales | ✅ La página muestra **"Pago pendiente de activación"** y no muestra ningún botón falso de pago |
| Crear orden sin credenciales (`POST /api/paypal/orders`) | ✅ HTTP 503 con el mensaje "PayPal no esta configurado: faltan PAYPAL_CLIENT_ID o PAYPAL_CLIENT_SECRET". Ningún cobro inventado |
| Webhook `POST /webhooks/paypal` | ✅ Primer evento registrado; el mismo evento enviado otra vez respondió `{"received":true,"duplicate":true}` (sin duplicados) |
| Estadísticas (`GET /api/stats`) | ✅ `totalLinks: 1, activeLinks: 1, paidCount: 0`, totales en 0 (no hay pagos reales) |
| Panel de enlaces | ✅ Muestra la URL pública completa del enlace con botón Copiar |
| Token inexistente `/pagar/no-existe` | ✅ HTTP 404 |

## Entorno 2 — Credenciales Sandbox FALSAS (puertos 3100/3200)

Variables: `PAYPAL_ENV=sandbox`, `PAYPAL_CLIENT_ID=CLIENT-ID-FALSO-DE-PRUEBA`,
`PAYPAL_CLIENT_SECRET=SECRET-FALSO-DE-PRUEBA`.

| Prueba | Resultado |
|---|---|
| Página de pago con Client ID configurado | ✅ Incluye el SDK oficial: `paypal.com/sdk/js?client-id=CLIENT-ID-FALSO-DE-PRUEBA` |
| Probar conexión / crear orden con credenciales falsas | ✅ **Falló, como debía**: desde esta máquina virtual la API de PayPal (`api-m.sandbox.paypal.com`) no respondió y la petición se cortó por tiempo de espera (15 s, con el arreglo de timeout descrito abajo). Mensaje devuelto: "No se pudo contactar a PayPal (red o tiempo de espera de 15s)", HTTP 502. **No se creó orden ni se marcó ningún pago** |
| Estadísticas tras el intento | ✅ Siguen en 0 pagos. Nada inventado |

> Nota honesta: en esta máquina no se pudo distinguir si PayPal rechaza las credenciales
> falsas con 401 porque la conexión saliente a `api-m.sandbox.paypal.com` expiró antes.
> En Render (internet normal) la misma prueba debe terminar en segundos con el rechazo
> de PayPal a las credenciales falsas, o en éxito con las credenciales verdaderas de
> Sandbox de Julio. Esa confirmación queda **pendiente de hacer tras el despliegue**.

### Fallo encontrado y corregido durante las pruebas

- La primera versión **se quedaba colgada** cuando PayPal no respondía (la prueba de
  conexión nunca terminaba). Se agregó tiempo límite a todas las llamadas a PayPal
  (15 s para el token, 20 s para el resto) y un error claro `PAYPAL_UNREACHABLE`.
  Re-probado: la orden con credenciales falsas ahora falla en ~15 s con mensaje, sin colgarse.

## Responsive — Android (~390px) y escritorio

Requisito del usuario: que se pueda abrir en su Android y en el navegador de su PC,
con la **misma URL pública**.

| Verificación | Resultado |
|---|---|
| Meta viewport en todas las páginas | ✅ `<meta name="viewport" content="width=device-width, initial-scale=1">` presente en el HTML servido |
| CSS móvil | ✅ `@media (max-width: 560px)`: botones e inputs grandes (16px, táctiles), menú que se envuelve, rejilla de estadísticas a 2 columnas, tablas con scroll horizontal dentro de su tarjeta |
| CSS escritorio | ✅ `@media (min-width: 900px)` y contenedor central de 880px; tarjeta de pago de máx. 520px centrada |
| Misma URL con User-Agent de Chrome en Android | ✅ `GET /pagar/:token` devuelve la página completa con **Todo pay** y **USD 25.00** |
| Misma URL con User-Agent de Chrome en Windows | ✅ Exactamente la misma página y contenido |

> Limitación honesta: en esta máquina **no hay un navegador headless disponible**, así que
> no se tomaron capturas de pantalla a 390px ni a escritorio. La verificación responsive
> se hizo a nivel de HTML/CSS servido y con agentes de usuario de Android y Windows.
> La confirmación visual final en el teléfono real de Julio queda pendiente para justo
> después del despliegue en Render (abrir el mismo enlace en su Chrome de Android y en su PC).

## Lo que NO se probó (pendiente, sin inventar)

- ❌ Un pago Sandbox completo de principio a fin: requiere las credenciales **reales de
  Sandbox** de la cuenta PayPal Business de Julio y una cuenta personal de Sandbox.
- ❌ El despliegue en Render: requiere la cuenta de hosting de Julio.
- ❌ El paso a Live: requiere sus credenciales Live.
- ❌ La verificación de firma de webhook con un evento real de PayPal: el endpoint está
  implementado y registra sin duplicados; la firma solo se verifica si se configura
  `PAYPAL_WEBHOOK_ID`.

## Datos de prueba

La base local de prueba (`data/db.json`) con el enlace de USD 25.00 se **eliminó** antes
de empaquetar: el proyecto se entrega con la base vacía, listo para desplegar.
