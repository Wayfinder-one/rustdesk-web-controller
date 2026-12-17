import { Message } from './message';
import { ConnType, RendezvousMessage } from './rendezvous';

test('generated protos preserve connection type and message bytes', () => {
  const request = RendezvousMessage.fromPartial({
    punch_hole_request: {
      id: '123456789',
      force_relay: true,
      conn_type: ConnType.FILE_TRANSFER,
    },
  });
  expect(
    RendezvousMessage.decode(RendezvousMessage.encode(request).finish())
      .punch_hole_request?.conn_type
  ).toBe(ConnType.FILE_TRANSFER);
  const message = Message.fromPartial({ misc: { refresh_video: true } });
  expect(
    Message.decode(Message.encode(message).finish()).misc?.refresh_video
  ).toBe(true);
});
