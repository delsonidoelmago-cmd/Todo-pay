# Todo pay — Plataforma de Links de Pago (versión pública)

Esta es la versión de la plataforma que vive **fuera de Muse**, en un hosting público.
Tú creas enlaces de pago en tu panel privado y cada enlace tiene una **URL pública real**
(`https://tu-servicio.onrender.com/pagar/XXXX`) que **cualquier cliente abre directo en su
navegador** — Chrome en Android, Chrome/Edge/Firefox en la PC — **sin cuenta de Muse y sin
instalar nada**. La misma URL sirve en el teléfono y en la computadora: el diseño es
responsive (en móvil ~390px se adapta con botones grandes y tablas con scroll horizontal;
en escritorio usa el ancho completo).

Los pagos se procesan **solo con PayPal Checkout** hacia tu cuenta PayPal Business.

---

## 1. Qué trae

- **Panel privado** con usuario y contraseña (variables de entorno): crear enlaces
  (cantidad, moneda, servicio, descripción, cliente opcional), copiar la URL pública
  completa, activar/desactivar enlaces, historial de transacciones con filtros y
  estadísticas desde la base de datos real.
- **Página pública de pago** por enlace (`/pagar/:token`) con el negocio (**Todo pay**),
  el servicio, el monto exacto y el botón oficial de PayPal.
- **Integración oficial PayPal REST desde el servidor**: la orden se crea en el servidor,
  se captura y **se vuelve a verificar en PayPal** (estado, importe y moneda contra el
  enlace guardado) antes de marcar cualquier pago como confirmado. Nada se marca pagado
  solo porque el navegador del cliente lo diga.
- **Webhook** `POST /webhooks/paypal` que registra eventos sin duplicados (si configuras
  `PAYPAL_WEBHOOK_ID`, además intenta verificar la firma).
- **Base de datos JSON persistente** en disco (`data/db.json`). Ojo: en el plan gratis de
  Render el disco se borra si el servicio se reinicia o se vuelve a desplegar; para
  producción seria conviene un plan con disco persistente o migrar a una base externa.
- **Sin datos de tarjetas**: nunca se piden ni se guardan números de tarjeta, CVV ni
  contraseñas de clientes. Las credenciales de PayPal viven solo en variables de entorno.

### Métodos de pago (verificado para República Dominicana)

- ✅ **PayPal Checkout**: activo. El cliente paga con su cuenta PayPal o con tarjeta
  Visa/Mastercard **dentro del flujo de PayPal**, como invitado, sin crear cuenta aquí.
- ❌ **No disponibles para cuentas de República Dominicana**: cobro directo con tarjeta
  fuera de PayPal (Advanced Card Payments), Google Pay y Apple Pay vía PayPal. Por eso
  la plataforma **no los muestra como botones**.

---

## 2. Desplegar en Render (gratis), paso a paso

1. Crea una cuenta en **render.com** (puedes entrar con tu correo o con GitHub).
2. Sube esta carpeta a un repositorio de **GitHub** (sin el archivo `.env` y sin
   `node_modules`; el `.gitignore` ya los excluye), **o** usa "New > Web Service" y
   conecta el repositorio.
   - Este proyecto ya trae `render.yaml`: Render lo detecta y configura solo el servicio.
   - Si lo haces a mano: Build Command `npm install`, Start Command `npm start`,
     plan **Free**, entorno **Node**.
3. En el servicio, ve a **Environment** y crea estas variables (ver `.env.example`):

   | Variable | Qué poner |
   |---|---|
   | `BUSINESS_NAME` | `Todo pay` |
   | `PUBLIC_BASE_URL` | La URL de tu servicio, ej. `https://plataforma-links-de-pago.onrender.com` (sin barra al final) |
   | `ADMIN_USER` | Tu usuario del panel, ej. `admin` |
   | `ADMIN_PASSWORD` | Una contraseña fuerte para tu panel (guárdala bien; no la compartas por chat) |
   | `SESSION_SECRET` | Una frase larga y aleatoria (32+ caracteres, inventada por ti) |
   | `PAYPAL_ENV` | `sandbox` primero; `live` cuando vayas a cobrar de verdad |
   | `PAYPAL_CLIENT_ID` | El Client ID de tu app de PayPal (paso 3) |
   | `PAYPAL_CLIENT_SECRET` | El Secret de tu app de PayPal (paso 3) |
   | `PAYPAL_WEBHOOK_ID` | Opcional, ver paso 5 |

4. Dale **Deploy**. Cuando termine, abre la URL de tu servicio: verás "Todo pay" y el
   botón para entrar al panel. Entra con tu `ADMIN_USER` y `ADMIN_PASSWORD`.

> Nota del plan gratis: el servicio "se duerme" tras ~15 minutos sin uso y el primer
> enlace que se abra después puede tardar unos segundos en despertar. Es normal en el
> plan gratuito.

## 3. Sacar tu Client ID y Secret de PayPal (Sandbox)

1. Entra a **developer.paypal.com** e inicia sesión con tu cuenta **PayPal Business**.
2. Ve a **Apps & Credentials**.
3. Déjalo en **Sandbox** y dale a **Create App**. Ponle un nombre (ej. "Todo pay") y créala.
4. La pantalla te muestra **Client ID** y **Secret** (dale a "Show" para ver el Secret).
5. Copia **esos dos valores** y pégalos en las variables de Render del paso 2.
   Nunca los mandes por chat ni los pongas en el código.

## 4. Probar en Sandbox (dinero de mentira)

1. Con las credenciales de Sandbox ya puestas, entra a tu panel y dale a
   **Configuración → Probar conexión con PayPal**. Debe decir que la conexión es correcta.
2. Crea un enlace de prueba (ej. USD 1.00) en **Enlaces** y copia su URL pública.
3. Abre esa URL **en el Chrome de tu Android** y también **en el navegador de tu PC**:
   es la misma dirección y debe verse bien en los dos, con el botón de PayPal.
4. Paga con una **cuenta personal de Sandbox** (en developer.paypal.com, en
   Testing Tools > Sandbox Accounts, ves el correo y la contraseña de la cuenta personal
   de prueba). No uses tu PayPal real en modo Sandbox.
5. Vuelve al panel: el pago debe aparecer en **Transacciones** como `COMPLETED` y sumar
   en el **Resumen**. Si no se verifica en PayPal, no se marca pagado.

## 5. Webhook (opcional, recomendado)

1. En developer.paypal.com, dentro de tu app, busca **Webhooks** y agrega uno con la URL
   `https://tu-servicio.onrender.com/webhooks/paypal` y el evento
   `PAYMENT.CAPTURE.COMPLETED`.
2. PayPal te da un **Webhook ID**: ponlo en la variable `PAYPAL_WEBHOOK_ID`.
3. Aun sin webhook, la plataforma confirma cada pago consultando la orden directamente
   en la API de PayPal.

## 6. Pasar a cobrar de verdad (Live)

1. En **Apps & Credentials** de PayPal cambia a la pestaña **Live**, crea (o abre) tu app
   y copia el Client ID y Secret **de Live** (son distintos a los de Sandbox).
2. En Render cambia: `PAYPAL_ENV=live` y reemplaza `PAYPAL_CLIENT_ID` /
   `PAYPAL_CLIENT_SECRET` por los de Live. Guarda y espera el redespliegue.
3. Crea un enlace real chiquito y hazte una primera compra de prueba con otra cuenta
   para confirmar que el dinero cae en tu PayPal Business.

## 7. Uso diario

- **Crear un cobro**: Panel → Enlaces → llena el formulario → Copiar enlace → mándalo por
  WhatsApp, Instagram, Facebook o correo. El cliente lo abre en su navegador y paga.
- **Revisar pagos**: Panel → Resumen (totales) y Transacciones (detalle y filtros).
- **Detener un cobro**: Panel → Enlaces → Desactivar. Un enlace desactivado ya no cobra.

## 8. Correr en tu computadora (opcional, para probar)

```bash
npm install
# crea un archivo .env copiando .env.example y llenando tus valores
npm start
# abre http://localhost:3000
```

---

**Pendiente que solo tú puedes hacer:** crear tu cuenta de hosting (Render) y poner tus
credenciales **Live** de PayPal cuando pases de Sandbox a cobrar de verdad. Sin esas
credenciales la página de pago muestra honestamente "Pago pendiente de activación" y no
cobra nada.
