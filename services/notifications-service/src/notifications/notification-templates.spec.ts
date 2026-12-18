import { EventEnvelope, PoisonMessageError } from '../messaging/event-envelope';
import { buildNotification, buildNotifications, buildOwnerNotification, formatMoney, formatWhen } from './notification-templates';

const envelope = (type: string, data: Record<string, unknown>): EventEnvelope => ({
  id: 'evt-1',
  type,
  occurredAt: '2026-10-20T12:00:00.000Z',
  correlationId: 'corr-1',
  data,
});

// Sábado 31/10/2026 21:30 en Buenos Aires = 00:30 UTC del domingo 01/11
const STARTS_AT = '2026-11-01T00:30:00.000Z';
const base = {
  reservationId: 'res-1',
  customerId: 'cust-1',
  restaurantId: 'rest-1',
  restaurantName: 'La Parrilla',
  startsAt: STARTS_AT,
  partySize: 4,
  timeZone: 'America/Argentina/Buenos_Aires',
};

describe('formatWhen', () => {
  it('muestra día y hora en la zona del restaurante, no en UTC', () => {
    expect(formatWhen(STARTS_AT, 'America/Argentina/Buenos_Aires')).toBe('sábado 31 de octubre a las 21:30');
  });

  it('la misma hora en otra zona da otro día y hora (prueba que la zona se usa)', () => {
    expect(formatWhen(STARTS_AT, 'UTC')).toBe('domingo 1 de noviembre a las 00:30');
  });

  it('medianoche se muestra como 00:xx y no como 24:xx', () => {
    expect(formatWhen('2026-11-01T03:05:00.000Z', 'America/Argentina/Buenos_Aires')).toBe('domingo 1 de noviembre a las 00:05');
  });

  it('una zona inválida cae a Buenos Aires en vez de perder la notificación', () => {
    expect(formatWhen(STARTS_AT, 'No/Existe')).toBe('sábado 31 de octubre a las 21:30');
  });

  it('sin zona usa Buenos Aires', () => {
    expect(formatWhen(STARTS_AT, undefined)).toBe('sábado 31 de octubre a las 21:30');
  });

  it.each([undefined, null, '', '   ', 'no es una fecha', 123])('con %p devuelve undefined', (value) => {
    expect(formatWhen(value, 'UTC')).toBeUndefined();
  });
});

describe('buildNotification', () => {
  describe('reservation.confirmed', () => {
    it('avisa al cliente con restaurante, personas y horario', () => {
      expect(buildNotification(envelope('reservation.confirmed', base))).toEqual({
        userId: 'cust-1',
        reservationId: 'res-1',
        restaurantId: 'rest-1',
        type: 'RESERVATION_CONFIRMED',
        title: 'Reserva confirmada',
        body: 'Tu mesa en La Parrilla para 4 personas el sábado 31 de octubre a las 21:30 está confirmada.',
      });
    });

    it('una persona va en singular', () => {
      const draft = buildNotification(envelope('reservation.confirmed', { ...base, partySize: 1 }));
      expect(draft?.body).toContain('para 1 persona el');
    });

    it('un evento viejo, sin nombre ni fecha, igual genera un mensaje razonable', () => {
      const draft = buildNotification(
        envelope('reservation.confirmed', { reservationId: 'res-1', customerId: 'cust-1', restaurantId: 'rest-1' }),
      );
      expect(draft?.body).toBe('Tu mesa en el restaurante está confirmada.');
    });

    it('un nombre de restaurante vacío se trata como ausente', () => {
      const draft = buildNotification(envelope('reservation.confirmed', { ...base, restaurantName: '  ' }));
      expect(draft?.body).toContain('Tu mesa en el restaurante');
    });
  });

  describe('reservation.cancelled', () => {
    it('si cancela el restaurante con seña, avisa que se devuelve', () => {
      const draft = buildNotification(
        envelope('reservation.cancelled', { ...base, reason: 'CANCELLED_BY_OWNER', refundable: true, depositCents: 20000 }),
      );
      expect(draft).toMatchObject({
        type: 'RESERVATION_CANCELLED_BY_RESTAURANT',
        title: 'El restaurante canceló tu reserva',
        body: 'La Parrilla canceló tu reserva para el sábado 31 de octubre a las 21:30. La seña se te devuelve.',
      });
    });

    it('si cancela el restaurante sin seña, no habla de devoluciones', () => {
      const draft = buildNotification(
        envelope('reservation.cancelled', { ...base, reason: 'CANCELLED_BY_OWNER', refundable: true, depositCents: 0 }),
      );
      expect(draft?.body).not.toMatch(/seña/);
    });

    it('si no es reembolsable lo dice en vez de prometer la devolución', () => {
      const draft = buildNotification(
        envelope('reservation.cancelled', { ...base, reason: 'CANCELLED_BY_OWNER', refundable: false, depositCents: 20000 }),
      );
      expect(draft?.body).toContain('La seña no se devuelve.');
    });

    it('el nombre sin restaurante arranca con mayúscula ("El restaurante canceló…")', () => {
      const draft = buildNotification(
        envelope('reservation.cancelled', { ...base, restaurantName: undefined, reason: 'CANCELLED_BY_OWNER' }),
      );
      expect(draft?.body.startsWith('El restaurante canceló')).toBe(true);
    });

    it('si el cobro falló, explica que se canceló y se puede reservar de nuevo', () => {
      const draft = buildNotification(envelope('reservation.cancelled', { ...base, reason: 'PAYMENT_FAILED', refundable: false }));
      expect(draft).toMatchObject({ type: 'RESERVATION_PAYMENT_FAILED', title: 'No se pudo cobrar la seña' });
      expect(draft?.body).toContain('La Parrilla');
      expect(draft?.body).toContain('Podés intentar reservar de nuevo');
    });

    it('si canceló el propio cliente NO se le avisa (devuelve null)', () => {
      expect(buildNotification(envelope('reservation.cancelled', { ...base, reason: 'CANCELLED_BY_CUSTOMER' }))).toBeNull();
    });

    it('una razón desconocida tampoco genera aviso: mejor callar que decir algo equivocado', () => {
      expect(buildNotification(envelope('reservation.cancelled', { ...base, reason: 'OTRA_COSA' }))).toBeNull();
    });
  });

  describe('reservation.expired', () => {
    it('avisa que venció por no pagar la seña', () => {
      expect(buildNotification(envelope('reservation.expired', base))).toMatchObject({
        type: 'RESERVATION_EXPIRED',
        title: 'Tu reserva venció',
        body: 'No se pagó la seña a tiempo, así que la mesa en La Parrilla para el sábado 31 de octubre a las 21:30 se liberó. Podés reservar de nuevo cuando quieras.',
      });
    });
  });

  describe('payment.refunded', () => {
    // Lo publica payments-service: sin restaurante ni fecha, con el monto y el motivo
    const refunded = { paymentId: 'pay-1', reservationId: 'res-1', customerId: 'cust-1', amountCents: 800000, currency: 'ARS' };
    // Intl separa el signo con un espacio duro (U+00A0): se normaliza a un espacio común para comparar
    const money = (text: string | undefined) => text?.replace(/\s/g, ' ');

    it('si canceló el cliente con tiempo, le confirma la devolución con el monto', () => {
      const draft = buildNotification(envelope('payment.refunded', { ...refunded, reason: 'CANCELLED_BY_CUSTOMER' }));
      expect(draft).toMatchObject({ userId: 'cust-1', reservationId: 'res-1', type: 'DEPOSIT_REFUNDED', title: 'Te devolvimos la seña' });
      expect(money(draft?.body)).toBe('Cancelaste con tiempo, así que te devolvimos los $ 8.000 de la seña.');
    });

    it('si canceló el restaurante, lo dice', () => {
      const draft = buildNotification(envelope('payment.refunded', { ...refunded, reason: 'CANCELLED_BY_OWNER' }));
      expect(money(draft?.body)).toBe('Te devolvimos los $ 8.000 de la seña de la reserva que canceló el restaurante.');
    });

    it.each(['RESERVATION_EXPIRED', 'RESERVATION_CANCELLED'])('si pagó tarde (%s), explica por qué se devuelve', (reason) => {
      const draft = buildNotification(envelope('payment.refunded', { ...refunded, reason }));
      expect(money(draft?.body)).toBe('El pago llegó cuando la reserva ya no estaba activa, así que te devolvimos los $ 8.000 de la seña.');
    });

    it('con centavos los muestra; sin monto ni motivo, el mensaje se arma igual', () => {
      expect(money(buildNotification(envelope('payment.refunded', { ...refunded, amountCents: 150050, reason: 'X' }))?.body)).toBe(
        'Te devolvimos los $ 1.500,50 de la seña de tu reserva.',
      );
      expect(buildNotification(envelope('payment.refunded', { reservationId: 'res-1', customerId: 'cust-1' }))?.body).toBe(
        'Te devolvimos la seña de tu reserva.',
      );
    });

    it('no inventa un restaurante: el evento no lo trae', () => {
      expect(buildNotification(envelope('payment.refunded', refunded))).not.toHaveProperty('restaurantId');
    });

    it('sin customerId (un payments-service viejo) va a la DLQ: no se sabe a quién avisar', () => {
      expect(() => buildNotification(envelope('payment.refunded', { ...refunded, customerId: undefined }))).toThrow(PoisonMessageError);
    });
  });

  describe('avisos para el dueño', () => {
    const withOwner = { ...base, ownerId: 'owner-1', customerName: 'Ana Pérez' };
    const cancelledByCustomer = { ...withOwner, reason: 'CANCELLED_BY_CUSTOMER', previousStatus: 'CONFIRMED', refundable: true, depositCents: 800000 };

    it('reserva confirmada: dos avisos, el del cliente con el id del evento y el del dueño con ":owner"', () => {
      const drafts = buildNotifications(envelope('reservation.confirmed', withOwner));
      expect(drafts.map((d) => [d.key, d.draft.userId, d.draft.type])).toEqual([
        ['evt-1', 'cust-1', 'RESERVATION_CONFIRMED'],
        ['evt-1:owner', 'owner-1', 'OWNER_NEW_RESERVATION'],
      ]);
      expect(drafts[1].draft).toMatchObject({
        title: 'Nueva reserva',
        body: 'Ana Pérez reservó una mesa para 4 personas en La Parrilla el sábado 31 de octubre a las 21:30.',
        reservationId: 'res-1',
        restaurantId: 'rest-1',
      });
    });

    it('el cliente cancela una reserva confirmada: al dueño le avisa que la mesa quedó libre (al cliente, nada)', () => {
      const drafts = buildNotifications(envelope('reservation.cancelled', cancelledByCustomer));
      expect(drafts).toHaveLength(1);
      expect(drafts[0]).toMatchObject({
        key: 'evt-1:owner',
        draft: {
          userId: 'owner-1',
          type: 'OWNER_RESERVATION_CANCELLED',
          title: 'Cancelaron una reserva',
          body: 'Ana Pérez canceló su reserva de 4 personas en La Parrilla del sábado 31 de octubre a las 21:30. La mesa quedó libre.',
        },
      });
    });

    it.each([
      ['el cliente canceló una que nunca pagó', { ...cancelledByCustomer, previousStatus: 'PENDING_PAYMENT' }],
      ['un evento sin previousStatus (de antes de este cambio)', { ...cancelledByCustomer, previousStatus: undefined }],
      ['canceló el propio dueño', { ...cancelledByCustomer, reason: 'CANCELLED_BY_OWNER' }],
      ['el pago fue rechazado', { ...cancelledByCustomer, reason: 'PAYMENT_FAILED', previousStatus: 'PENDING_PAYMENT' }],
    ])('cancelación sin aviso al dueño: %s', (_label, data) => {
      expect(buildOwnerNotification(envelope('reservation.cancelled', data))).toBeNull();
    });

    it.each([
      ['una reserva vieja, sin dueño guardado', { ...base, customerName: 'Ana Pérez' }],
      ['el dueño reservó en su propio local', { ...withOwner, ownerId: 'cust-1' }],
    ])('confirmada sin aviso al dueño: %s', (_label, data) => {
      expect(buildOwnerNotification(envelope('reservation.confirmed', data))).toBeNull();
    });

    it('vencidas y devoluciones no le avisan al dueño', () => {
      expect(buildOwnerNotification(envelope('reservation.expired', withOwner))).toBeNull();
      expect(buildOwnerNotification(envelope('payment.refunded', { ...withOwner, amountCents: 800000 }))).toBeNull();
    });

    it('sin nombre del cliente ni del restaurante, el mensaje se arma igual', () => {
      const draft = buildOwnerNotification(envelope('reservation.confirmed', { reservationId: 'res-1', customerId: 'cust-1', ownerId: 'owner-1' }));
      expect(draft?.body).toBe('Un cliente reservó una mesa en tu restaurante.');
    });
  });

  describe('formatMoney', () => {
    it.each([0, -100, 12.5, '800000', undefined])('con %p devuelve undefined', (value) => {
      expect(formatMoney(value, 'ARS')).toBeUndefined();
    });

    it('una moneda inválida no rompe el aviso', () => {
      expect(formatMoney(800000, 'NO-ES-MONEDA')).toBe('8000 NO-ES-MONEDA');
    });
  });

  describe('eventos que no sirven', () => {
    it.each([
      ['sin customerId', { ...base, customerId: undefined }],
      ['con customerId vacío', { ...base, customerId: '' }],
      ['sin reservationId', { ...base, reservationId: undefined }],
    ])('un evento %s va a la DLQ (PoisonMessageError): reintentarlo no lo arregla', (_label, data) => {
      expect(() => buildNotification(envelope('reservation.confirmed', data))).toThrow(PoisonMessageError);
    });

    it('un tipo de evento que no escuchamos también es venenoso', () => {
      expect(() => buildNotification(envelope('payment.succeeded', base))).toThrow(PoisonMessageError);
    });
  });

  describe('solicitud para ser dueño', () => {
    const request = { requestId: 'req-1', userId: 'user-1', restaurantName: 'La Esquina de Ana' };

    it('aprobada: avisa con el nombre del local, sin reserva ni restaurante asociados', () => {
      expect(buildNotification(envelope('owner-request.approved', request))).toEqual({
        userId: 'user-1',
        type: 'OWNER_REQUEST_APPROVED',
        title: 'Ya sos dueño de restaurante',
        body: 'Aprobamos tu solicitud para La Esquina de Ana. Ya podés cargar tu restaurante desde el panel.',
      });
    });

    it('rechazada: incluye el motivo y dice que puede volver a enviarla', () => {
      const draft = buildNotification(envelope('owner-request.rejected', { ...request, reason: 'Falta el teléfono del local' }));
      expect(draft).toMatchObject({ userId: 'user-1', type: 'OWNER_REQUEST_REJECTED', title: 'Tu solicitud no fue aprobada' });
      expect(draft?.body).toBe(
        'Revisamos tu solicitud para La Esquina de Ana y no la aprobamos. Motivo: Falta el teléfono del local. Podés corregir los datos y enviarla de nuevo.',
      );
    });

    it('un motivo que ya termina en punto no queda con dos', () => {
      const draft = buildNotification(envelope('owner-request.rejected', { ...request, reason: 'No pudimos verificar el local.' }));
      expect(draft?.body).toContain('Motivo: No pudimos verificar el local. Podés');
    });

    it('sin nombre del local ni motivo, el mensaje se arma igual', () => {
      expect(buildNotification(envelope('owner-request.rejected', { userId: 'user-1' }))?.body).toBe(
        'Revisamos tu solicitud y no la aprobamos. Podés corregir los datos y enviarla de nuevo.',
      );
    });

    it('sin userId va a la DLQ: no se sabe a quién avisar', () => {
      expect(() => buildNotification(envelope('owner-request.approved', { ...request, userId: undefined }))).toThrow(PoisonMessageError);
    });

    it('un tipo de la familia que no existe también es venenoso', () => {
      expect(() => buildNotification(envelope('owner-request.created', request))).toThrow(PoisonMessageError);
    });
  });
});

describe('cuenta de la mesa (tab.paid)', () => {
  const paid = { tabId: 'tab-1', ownerId: 'owner-1', restaurantId: 'rest-1', restaurantName: 'La Parrilla', tableNumber: 4, currency: 'ARS', totalCents: 1500000, depositCents: 400000, amountPaidCents: 1100000 };

  it('avisa al dueño qué mesa pagó y cuánto, con el id del evento como clave', () => {
    expect(buildNotifications(envelope('tab.paid', paid))).toEqual([
      {
        key: 'evt-1',
        draft: {
          userId: 'owner-1',
          restaurantId: 'rest-1',
          type: 'OWNER_TAB_PAID',
          title: 'La mesa 4 pagó',
          body: `La mesa 4 de La Parrilla pagó ${formatMoney(1100000, 'ARS')} con el QR. La mesa quedó libre.`,
        },
      },
    ]);
  });

  it('si la seña cubría todo (no se cobró nada) no avisa: el dueño lo vio al cerrar la cuenta', () => {
    expect(buildNotifications(envelope('tab.paid', { ...paid, amountPaidCents: 0 }))).toEqual([]);
  });

  it('sin dueño no se sabe a quién avisar: va a la DLQ', () => {
    expect(() => buildNotifications(envelope('tab.paid', { ...paid, ownerId: undefined }))).toThrow(PoisonMessageError);
  });

  it('otro evento de cuentas no se sabe avisar: va a la DLQ', () => {
    expect(() => buildNotifications(envelope('tab.closed', paid))).toThrow(PoisonMessageError);
  });
});
