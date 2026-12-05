import { Component, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { useI18n } from '@/i18n';
import { isStaleAppError, reloadOnce, reportError } from '@/lib/errorReports';

function Fallback({ retry }: { retry: () => void }) {
  const { t } = useI18n();
  return (
    <div role="alert" className="mx-auto max-w-md px-4 py-20 text-center">
      <h1 className="text-xl font-bold">{t('error.title')}</h1>
      <p className="mt-2 text-sm text-muted">{t('error.body')}</p>
      <div className="mt-5 flex justify-center gap-3">
        <Button variant="accent" onClick={retry}>{t('error.retry')}</Button>
        <Button variant="outline" onClick={() => window.location.reload()}>{t('error.reload')}</Button>
      </div>
    </div>
  );
}

class Boundary extends Component<{ resetKey: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    if (isStaleAppError(error) && reloadOnce()) return;
    reportError(error);
  }
  componentDidUpdate(previous: { resetKey: string }) {
    // Moving to another page leaves the broken one behind.
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }
  render() {
    return this.state.failed ? <Fallback retry={() => this.setState({ failed: false })} /> : this.props.children;
  }
}

/** Keeps a broken page from taking the whole app, menu included, down with it. */
export function ErrorBoundary({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return <Boundary resetKey={pathname}>{children}</Boundary>;
}
