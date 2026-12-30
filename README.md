# RestoApp

Plataforma de **reservas de restaurantes con seña**. El cliente elige un restaurante, un día y un horario, paga una seña para retener la mesa y recibe la confirmación. El dueño administra sus locales, la carta y las reservas del día, y al final de la comida le cobra la cuenta a cada mesa con un QR.

Por dentro es un sistema de **microservicios** con NestJS que se coordinan por eventos, el tipo de arquitectura que usan las empresas cuando un solo backend ya no alcanza.

🔗 **Demo en vivo:** https://restoapp.duckdns.org. En «Ingresar» están los botones **Probar como dueño** y **Probar como cliente**, para entrar sin registrarse.

> Los pagos son simulados: no se cobra dinero real. Al pagar la seña o la cuenta se elige un medio de prueba (aprobado, rechazado, lento...) para ver cómo responde el sistema en cada caso.

| Panel del dueño | La cuenta de una mesa, con su QR |
|---|---|
| ![Panel del dueño: las reservas del día con su estado](./docs/img/panel.png) | ![Cuenta cerrada de una mesa: total, seña descontada y QR para pagar](./docs/img/mesa-qr.png) |
| **Inicio** | **Reservar una mesa** |
| ![Inicio con los restaurantes](./docs/img/inicio.png) | ![Restaurante con los horarios libres para reservar](./docs/img/restaurante.png) |

<p align="center">
  <img src="./docs/img/pagar-celular.png" width="230" alt="La cuenta en el celular después de escanear el QR, con la seña descontada">
  <img src="./docs/img/pagado-celular.png" width="230" alt="Cuenta paga: se le avisa al local">
  <img src="./docs/img/celular.png" width="230" alt="Reservar una mesa desde el celular">
</p>
<p align="center"><em>En el celular: la mesa escanea el QR y paga sin tener cuenta · reservar una mesa</em></p>

## Probalo en 3 minutos

1. Entrá a la [demo](https://restoapp.duckdns.org), tocá **Ingresar** y después **Probar como cliente**. Elegí *Bodegón La Demo* y un horario de hoy, y pagá la seña con «Tarjeta aprobada». Con «Tarjeta rechazada» o «Pago lento» se ve cómo reacciona el sistema.
2. Salí y entrá con **Probar como dueño**: la reserva nueva llegó a la campanita y aparece en el panel del día.
3. En **Mesas y cuentas**, tocá la mesa de tu reserva (o la de cualquier reserva de ejemplo de hoy) y abrí la cuenta con ella. Cargá un par de platos y cerrá la cuenta: la seña ya viene descontada y aparece el QR.
4. Escaneá el QR con el celular (o tocá «Abrir la página de pago») y pagá. La mesa se libera sola, llega el aviso y la reserva queda como «asistió».

La demo vuelve a su estado inicial todos los días.

## Qué se puede hacer

**Como cliente**

- **Buscar restaurantes** por nombre o tipo de cocina, y ver su carta y sus horarios.
- **Reservar una mesa**: se elige la cantidad de personas y el día, y la app muestra solo los horarios que tienen mesa libre.
- **Pagar la seña**: la mesa queda retenida 15 minutos mientras tanto. Si el pago se rechaza o no se completa a tiempo, la reserva se cancela y la mesa vuelve a estar disponible.
- **Mis reservas**: ver el estado de cada una, pagar las pendientes y cancelar. Cancelando con más de 24 horas de anticipación, la seña se devuelve.
- **Pagar la cuenta con el QR**: al terminar de comer, se escanea el QR que muestra el mozo y desde el celular se ve el detalle, con la seña ya descontada, y se paga. No hace falta tener cuenta en la app.
- **Notificaciones**: una bandeja que se llena sola cuando la reserva se confirma, vence, o se cancela por un pago rechazado o porque la canceló el restaurante, cuando se devuelve la seña, y cuando se revisa la solicitud para ser dueño.
- **Pedir ser dueño**: se mandan los datos del local y, cuando un administrador lo aprueba, aparece el panel del dueño sin cerrar sesión.

**Como dueño de un restaurante**

- **Gestionar sus locales**: crear, editar y eliminar restaurantes, con sus mesas y horarios.
- **Armar la carta**: agregar, editar, pausar y quitar platos.
- **Llevar la cuenta de cada mesa**: abrirla con una reserva del día o para alguien que llegó sin reservar, cargar los platos de la carta y cerrarla. La seña se descuenta sola y aparece un QR para que la mesa pague. Cuando paga, llega el aviso, la mesa queda libre y, si era de una reserva, se marca sola como «asistió».
- **Ver las reservas del local**, con un resumen del día por estado, marcar si el cliente vino o no y cancelar (en ese caso la seña se devuelve siempre).
- **Enterarse al instante** en la campanita cuando entra una reserva nueva o un cliente cancela una que estaba confirmada.

**Como administrador**

- **Revisar las solicitudes para ser dueño**: aprobarlas o rechazarlas con un motivo, que le llega al cliente.

---

## Detalles técnicos

Siete servicios de backend y un frontend, cada uno con su propia responsabilidad y su propia base de datos. El frontend habla con un único punto de entrada (el BFF), y los servicios que necesitan coordinarse lo hacen con eventos por RabbitMQ en vez de llamarse entre sí.

### Stack

| Capa | Tecnología |
|---|---|
| Frontend | React 19, TypeScript, Vite, Tailwind CSS 4, React Query, Redux Toolkit, React Router |
| Backend | NestJS 11 (Node 24), TypeScript |
| Bases de datos | PostgreSQL (TypeORM, con migraciones) y MongoDB (Mongoose) |
| Mensajería | RabbitMQ |
| Caché | Redis |
| Logs | JSON con `correlationId`, Loki y Grafana |
| Testing | Jest, Vitest + Testing Library, integración contra bases y RabbitMQ reales, prueba de punta a punta |
| Infraestructura | Docker, GitHub Actions, GitHub Container Registry, Caddy, VPS en Hetzner |

### Arquitectura

```
Navegador ──▶ Caddy (HTTPS) ──▶ nginx (front) ──▶ web-bff ──┬──▶ auth           (PostgreSQL)
                                                             ├──▶ restaurants    (MongoDB + Redis)
                                                             ├──▶ reservations   (PostgreSQL) ─┐
                                                             ├──▶ payments       (PostgreSQL) ─┤
                                                             ├──▶ tabs           (PostgreSQL) ─┼─ RabbitMQ
                                                             └──▶ notifications  (MongoDB) ────┘
```

| Servicio | Qué hace |
|---|---|
| `auth-service` | Registro, login, JWT, roles (cliente, dueño y admin) y solicitudes para ser dueño |
| `restaurants-service` | Restaurantes, mesas, horarios y carta, con caché en Redis |
| `reservations-service` | Disponibilidad, reservas, seña y vencimiento |
| `payments-service` | Cobro de la seña, webhooks de la pasarela y reembolsos |
| `tabs-service` | La cuenta de cada mesa: platos consumidos, seña descontada y código para pagar con QR |
| `notifications-service` | Escucha los eventos de reservas, de la cuenta de la mesa y de las solicitudes para ser dueño, y arma la bandeja de avisos |
| `web-bff` | Única puerta del frontend: valida el JWT y junta datos de varios servicios |

### Cómo funciona una reserva con seña

1. El cliente reserva: `reservations-service` guarda la reserva como pendiente de pago y retiene la mesa. En la misma transacción deja anotado el evento `reservation.created`.
2. Ese evento llega por RabbitMQ a `payments-service`, que crea el pago pendiente.
3. El cliente paga. La pasarela responde al instante, o avisa más tarde con un **webhook firmado**.
4. `payments-service` publica `payment.succeeded`, la reserva pasa a confirmada y `reservations-service` publica `reservation.confirmed`. Con ese evento, `notifications-service` le deja el aviso al cliente.
5. Si el pago se rechaza, la reserva se cancela y la mesa se libera. Si nadie paga a tiempo, vence sola.

Ningún servicio llama a otro para esto: si `payments-service` se cae un rato, las reservas se siguen tomando y los eventos esperan hasta que vuelva.

### Cómo funciona la cuenta de la mesa

1. El dueño abre la cuenta y carga los platos. `tabs-service` copia el nombre y el precio de la carta en ese momento: si después cambia el precio, la cuenta no cambia.
2. Al cerrarla se descuenta la seña de la reserva y se genera un código al azar, que es lo que lleva el QR. En la misma transacción queda anotado `tab.closed`, y con ese evento `payments-service` prepara el cobro.
3. Quien tenga el QR paga desde el celular, sin iniciar sesión. Como esa página es pública, el BFF le pone un límite de pedidos por IP y por código.
4. Con el pago aprobado, la cuenta pasa a paga y publica `tab.paid`. Con ese evento, `notifications-service` le deja el aviso al dueño en la campanita y, si la cuenta era de una reserva, `reservations-service` la marca como «asistió».

### Decisiones destacadas

- **Imposible reservar la misma mesa dos veces**, aunque dos personas aprieten "Reservar" en el mismo instante. Lo garantiza la base de datos con una restricción de exclusión de PostgreSQL, no un "¿está libre?" en el código, que falla con pedidos simultáneos. Lo prueban tests de integración con pedidos concurrentes.
- **Ningún evento se pierde ni se aplica dos veces.** Los eventos se guardan en la misma transacción que el cambio (*transactional outbox*) y se publican después, y cada consumidor registra lo que ya procesó. Los mensajes que fallan se reintentan y, si no hay caso, van a una cola aparte para revisarlos.
- **Nunca se cobra dos veces**, ni con doble click ni con reintentos por mala conexión: cada pago lleva una `Idempotency-Key`, y repetirla devuelve el mismo resultado sin volver a cobrar.
- **Cada usuario ve solo lo suyo.** Todo se filtra por el usuario del token, y pedir la reserva de otro responde 404, igual que si no existiera.
- **Medido antes de optimizar.** La pantalla "Mis reservas" pasó de **34 llamadas internas a 3**, y su tiempo de respuesta (p95) bajó un 82 %. Con el caché en Redis, a 100 pedidos por segundo los errores bajaron de **7,8 % a 0 %** y el p95 de **6,1 s a 28 ms**.
- **Un pedido se puede seguir de punta a punta**: el `correlationId` viaja por HTTP y por los eventos, así que en Grafana se ve el recorrido completo de una reserva por todos los servicios.

### Seguridad

- **Login con límite de intentos por IP**, y la IP es la real aunque haya dos proxies adelante: un `X-Forwarded-For` inventado no lo saltea.
- **Headers de seguridad** en todas las respuestas: CSP estricta, HSTS, protección contra iframes.
- **Los servicios no arrancan con secretos débiles** ni con los valores de ejemplo, y en producción no hay contraseñas por defecto.
- **En producción solo Caddy está expuesto a internet.** Bases, RabbitMQ y servicios quedan en la red interna de Docker.
- **Webhooks autenticados con firma HMAC** sobre el cuerpo exacto, con protección contra repeticiones.

### Calidad y CI/CD

- **En cada pull request** corren lint, los tests unitarios de los 8 paquetes, los de integración contra PostgreSQL, RabbitMQ y Redis reales, el build de las imágenes y una prueba de punta a punta. Esa prueba levanta el sistema completo con Docker y recorre la saga de la seña, la solicitud para ser dueño y la cuenta de la mesa con 150 verificaciones.
- **Al mergear a `main`** se publican las imágenes en GitHub Container Registry, solo si el CI pasó. El servidor usa esas mismas imágenes.
- **Dependabot** mantiene las dependencias al día.

### Correr en local

Requisitos: Node 24+ y Docker.

```bash
git clone https://github.com/AgustinRodriguez23/RestoApp.git
cd RestoApp
cp .env.example .env    # cambiá JWT_SECRET y GATEWAY_WEBHOOK_SECRET: openssl rand -hex 32
npm install
npm run up              # todo en contenedores: http://localhost:5173
```

Cada servicio expone su Swagger en `/docs`; el del BFF queda en http://localhost:3000/docs.

```bash
npm test                # unitarios de todos los servicios
npm run test:integration    # antes: npm run infra:up (bases y RabbitMQ)
npm run test:e2e        # la saga completa contra el sistema en marcha
npm run lint
```

### Deploy

Corre en un VPS de Hetzner con `docker-compose.prod.yml`. Caddy pide y renueva solo el certificado HTTPS, y el servidor baja las imágenes ya publicadas por el CI en vez de construirlas. Las bases se respaldan todas las noches con un script y `cron`.

Cómo se actualiza, se vuelve a una versión anterior, se miran los logs y se restaura un backup: [`docs/OPERACION.md`](./docs/OPERACION.md).

### Documentación técnica

El detalle de cada decisión, con las alternativas que se descartaron, las mediciones y las limitaciones conocidas, está en [`docs/ARQUITECTURA.md`](./docs/ARQUITECTURA.md). Las pruebas de carga se pueden repetir con el kit de [`perf/`](./perf/README.md).

### Próximos pasos

- **Cobro real con Mercado Pago**: la pasarela ya está detrás de una interfaz, así que sumarla no cambia el resto del servicio.

## Contacto

**Agustín Rodríguez** · Desarrollador full stack

📧 agustinlihuel@gmail.com
💼 [LinkedIn](https://www.linkedin.com/in/agustin-lihuel-rodr%C3%ADguez-9968b7353/)
🐙 [GitHub](https://github.com/AgustinRodriguez23)
