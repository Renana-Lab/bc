import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import MarketSellerBotsCard from './MarketSellerBotsCard';

const stateBody = (extra = {}) => ({
  version: 1,
  presence: { state: 'active', count: 2 },
  lastRunAt: null,
  config: {
    enabled: true, presenceMode: 'sweep', minActiveParticipants: 1, activeWindowMinutes: 5, idleGraceMinutes: 5, allowBuyerBotsOnSellerAuctions: false, nextSlot: 2,
    bots: [{ id: 'bot-1', running: true, maxConcurrentOpen: 1, spacingSeconds: 60, balance: 120, identifier: 'seller-bot-1@bots.invalid', openAuctions: 1, lastError: null,
      items: [{ slot: 1, seqBase: 0, description: 'Weather\nHourly', payloadBytes: 11, minimumBid: 5, durationMinutes: 3, quantity: 4, created: 2 }] }],
  },
  ...extra,
});

test('loads, shows progress and saves the edited configuration without a minimum balance', async () => {
  const calls = [];
  const api = jest.fn(async (path, body) => { calls.push([path, body]); return path === '/admin/seller-bots' && body ? { version: 2 } : stateBody(); });
  render(<MarketSellerBotsCard api={api} defaultOpen />);
  expect(await screen.findByTestId('progress-bot-1-0')).toHaveTextContent('2 / 4 created');
  expect(screen.getByTestId('presence-chip')).toHaveTextContent('Active 2');
  expect(screen.getByTestId('balance-bot-1')).toHaveTextContent('120 budget');
  expect(screen.queryByLabelText(/Min balance/)).toBeNull();
  fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '6' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.getByTestId('seller-message')).toHaveTextContent('Saved.'));
  const [, saved] = calls.find(([path, body]) => path === '/admin/seller-bots' && body);
  expect(saved.version).toBe(1);
  expect(saved.bots[0]).toEqual({ id: 'bot-1', running: true, maxConcurrentOpen: 1, spacingSeconds: 60, items: [{ slot: 1, description: 'Weather\nHourly', payload: '', minimumBid: 5, durationMinutes: 3, quantity: 6 }] });
});

test('a 409 keeps the edits and offers discard or overwrite', async () => {
  let saves = 0;
  const api = jest.fn(async (path, body) => {
    if (path === '/admin/seller-bots' && body) { saves += 1; throw Object.assign(new Error('changed elsewhere'), { status: 409 }); }
    return stateBody({ version: 1 + saves });
  });
  render(<MarketSellerBotsCard api={api} defaultOpen />);
  fireEvent.change(await screen.findByLabelText('Spacing (s)'), { target: { value: '90' } });
  fireEvent.change(screen.getByLabelText('Title bot-1 1'), { target: { value: 'Rain' } });
  fireEvent.change(screen.getByLabelText('Description bot-1 1'), { target: { value: 'Daily totals' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByTestId('seller-conflict')).toBeInTheDocument();
  expect(screen.getByLabelText('Spacing (s)')).toHaveValue('90');
  await waitFor(() => expect(screen.getByRole('button', { name: /Keep my edits/ })).not.toBeDisabled());
  fireEvent.click(screen.getByRole('button', { name: /Keep my edits/ }));
  expect(screen.getByLabelText('Title bot-1 1')).toHaveValue('Rain');
  expect(screen.getByLabelText('Description bot-1 1')).toHaveValue('Daily totals');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(saves).toBe(2));
  const [, saved] = api.mock.calls.filter(([path, body]) => path === '/admin/seller-bots' && body)[1];
  expect(saved.version).toBe(2);
  expect(saved.bots[0]).toMatchObject({ spacingSeconds: 90, items: [{ description: 'Rain\nDaily totals' }] });
});

test('no seller bots on the server: not deployed', async () => {
  const api = jest.fn(async () => { throw Object.assign(new Error('Seller bots are not deployed'), { status: 404 }); });
  render(<MarketSellerBotsCard api={api} defaultOpen />);
  expect(await screen.findByTestId('seller-not-deployed')).toBeInTheDocument();
});
