import { fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { isStaleAppError, reloadOnce } from '@/lib/errorReports';
import { ErrorBoundary } from './ErrorBoundary';

const broken = { now: true };
function Page() {
  if (broken.now) throw new TypeError('boom');
  return <p>Page works</p>;
}

describe('a page that breaks', () => {
  afterEach(() => { vi.restoreAllMocks(); sessionStorage.clear(); });

  it('is contained, reported once, retried, and left behind by navigating away', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'));
    broken.now = true;
    render(
      <I18nProvider>
        <MemoryRouter initialEntries={['/bad']}>
          <Link to="/other">Elsewhere</Link>
          <ErrorBoundary>
            <Routes><Route path="/bad" element={<Page />} /><Route path="/other" element={<p>Other page</p>} /></Routes>
          </ErrorBoundary>
        </MemoryRouter>
      </I18nProvider>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong on this page');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(fetchSpy.mock.calls.filter(([url]) => url === '/api/v1/client-errors')).toHaveLength(1);
    fireEvent.click(screen.getByRole('link', { name: 'Elsewhere' }));
    expect(screen.getByText('Other page')).toBeInTheDocument();
  });

  it('reloads for a replaced app version, but not in a loop', () => {
    expect(isStaleAppError(new TypeError('Failed to fetch dynamically imported module: x'))).toBe(true);
    expect(isStaleAppError(new TypeError('boom'))).toBe(false);
    const reload = vi.fn();
    expect(reloadOnce(reload, 100_000)).toBe(true);
    expect(reloadOnce(reload, 130_000)).toBe(false);
    expect(reloadOnce(reload, 200_000)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
