import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Shop } from '../pages/Shop';
import * as shopService from '../services/shopService';
import { ThemeProvider } from '../context/ThemeContext';
import { OrderStatusResponse } from '../types/shop';

// Mock de canvas-confetti
vi.mock('canvas-confetti', () => ({
  default: vi.fn(),
}));

describe('Shop - Rastreio de Encomenda quando não há campanha ativa', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.history.pushState({}, '', '/merch');
  });

  const mockOrderResponse: OrderStatusResponse = {
    orderId: 'SW-2026-7777',
    paymentStatus: 'paid',
    orderStatus: 'in_production',
    paidAt: '2026-10-15T14:00:00.000Z',
    createdAt: '2026-10-15T13:50:00.000Z',
    studentName: 'João Silva',
    size: 'M',
    color: 'Preto',
    totalAmount: 25.0,
    deliveryType: 'pickup',
    pickupLocation: 'Gabinete NEEI',
  };

  it('permite abrir o modal de Seguir Encomenda a partir do botão no topo e do card central quando não há campanha ativa', async () => {
    const user = userEvent.setup();

    vi.spyOn(shopService, 'fetchShopCampaign').mockResolvedValue({
      campaign: null,
      campaigns: [],
      isSandbox: false,
      sweatsAvailable: false,
    });

    render(
      <ThemeProvider>
        <Shop />
      </ThemeProvider>
    );

    // Aguarda o término do loading e apresentação do ecrã de sem campanhas
    await waitFor(() => {
      expect(screen.getByText('Nenhuma Campanha Ativa de Momento')).toBeInTheDocument();
    });

    // O cabeçalho mantém a identidade visual e o título da merch
    expect(screen.getByRole('heading', { level: 1, name: /Merchandise/i })).toBeInTheDocument();
    expect(screen.getByText(/Já realizaste uma encomenda anteriormente\?/i)).toBeInTheDocument();

    // Existem os botões para Seguir Encomenda (no cabeçalho e no card central)
    const trackBtns = screen.getAllByRole('button', { name: /Seguir Encomenda/i });
    expect(trackBtns.length).toBeGreaterThanOrEqual(2);

    // Clica no botão de seguir encomenda do cabeçalho
    await user.click(trackBtns[0]);

    // O modal abre com o formulário de pesquisa
    await waitFor(() => {
      expect(
        screen.getByPlaceholderText('Introduz o código (ex: SW-2026-1234)')
      ).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: /Consultar Estado/i })).toBeInTheDocument();
  });

  it('pesquisa e apresenta o estado da encomenda no modal mesmo com a loja sem campanha ativa', async () => {
    const user = userEvent.setup();

    vi.spyOn(shopService, 'fetchShopCampaign').mockResolvedValue({
      campaign: null,
      campaigns: [],
      isSandbox: false,
      sweatsAvailable: false,
    });

    const fetchOrderSpy = vi
      .spyOn(shopService, 'fetchOrderStatus')
      .mockResolvedValue(mockOrderResponse);

    render(
      <ThemeProvider>
        <Shop />
      </ThemeProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('Nenhuma Campanha Ativa de Momento')).toBeInTheDocument();
    });

    // Clica no botão do card central
    const trackBtns = screen.getAllByRole('button', { name: /Seguir Encomenda/i });
    const emptyStateBtn = trackBtns[1] || trackBtns[0];
    await user.click(emptyStateBtn);

    const input = screen.getByPlaceholderText('Introduz o código (ex: SW-2026-1234)');
    await user.type(input, 'SW-2026-7777');

    const submitBtn = screen.getByRole('button', { name: /Consultar Estado/i });
    await user.click(submitBtn);

    expect(fetchOrderSpy).toHaveBeenCalledWith('SW-2026-7777');

    await waitFor(() => {
      expect(screen.getByText('SW-2026-7777')).toBeInTheDocument();
      expect(screen.getByText('João Silva')).toBeInTheDocument();
      expect(screen.getByText('Em Produção')).toBeInTheDocument();
    });
  });

  it('abre automaticamente o rastreador se o utilizador aceder com parâmetro ?track=SW-... mesmo sem campanha', async () => {
    window.history.pushState({}, '', '/merch?track=SW-2026-7777');

    vi.spyOn(shopService, 'fetchShopCampaign').mockResolvedValue({
      campaign: null,
      campaigns: [],
      isSandbox: false,
      sweatsAvailable: false,
    });

    const fetchOrderSpy = vi
      .spyOn(shopService, 'fetchOrderStatus')
      .mockResolvedValue(mockOrderResponse);

    render(
      <ThemeProvider>
        <Shop />
      </ThemeProvider>
    );

    // O modal deve abrir automaticamente e consultar a encomenda pelo ID do URL
    await waitFor(() => {
      expect(fetchOrderSpy).toHaveBeenCalledWith('SW-2026-7777');
      expect(screen.getByText('SW-2026-7777')).toBeInTheDocument();
      expect(screen.getByText('João Silva')).toBeInTheDocument();
    });
  });

  it('lida com rejeição "Nenhuma campanha ativa no momento" apresentando o ecrã informativo e botão de rastreio', async () => {
    vi.spyOn(shopService, 'fetchShopCampaign').mockRejectedValue(
      new Error('Nenhuma campanha ativa no momento.')
    );

    render(
      <ThemeProvider>
        <Shop />
      </ThemeProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('Nenhuma Campanha Ativa de Momento')).toBeInTheDocument();
    });

    const trackBtns = screen.getAllByRole('button', { name: /Seguir Encomenda/i });
    expect(trackBtns.length).toBeGreaterThanOrEqual(1);
  });

  it('serviço fetchShopCampaign trata 404 como ausência de campanha ativa', async () => {
    // Mock do fetch global para simular 404 do backend
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      headers: {
        get: (h: string) => (h.toLowerCase() === 'content-type' ? 'application/json' : null),
      },
      json: async () => ({ error: 'Nenhuma campanha ativa no momento.' }),
    } as any);

    try {
      const data = await shopService.fetchShopCampaign();
      expect(data.campaign).toBeNull();
      expect(data.campaigns).toEqual([]);
      expect(data.sweatsAvailable).toBe(false);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
