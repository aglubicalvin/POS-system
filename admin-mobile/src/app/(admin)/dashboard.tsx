import { useCallback, useEffect, useState } from 'react';
import { usePathname, useRouter } from 'expo-router';
import { DashboardView } from '@/components/dashboard/DashboardView';
import { useAdminAuth } from '@/context/AuthContext';
import { activeNavKey, type DashboardPeriod, type NavItem } from '@/lib/dashboard-view';
import { fetchDashboard, type DashboardData } from '@/lib/queries';

/**
 * Dashboard route. It owns the data lifecycle and the navigation callbacks;
 * every pixel is rendered by DashboardView, which is also what the layout
 * harness renders outside the auth gate.
 *
 * The authorization boundary is unchanged: this screen only renders inside the
 * (admin) group, whose layout redirects unless the backend-verified gate is
 * green, and every read below is RLS-gated server-side.
 */
export default function Dashboard() {
  const { signOut } = useAdminAuth();
  const router = useRouter();
  const pathname = usePathname();

  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [period, setPeriod] = useState<DashboardPeriod>('week');

  const load = useCallback(async () => {
    try {
      setError(null);
      setData(await fetchDashboard());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load dashboard');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  const onNavigate = useCallback(
    (item: NavItem) => {
      // item.href is the router's own Href type (see NavHref), so no cast.
      router.push(item.href);
    },
    [router],
  );

  const onSignOut = useCallback(() => {
    void signOut();
  }, [signOut]);

  return (
    <DashboardView
      data={data}
      error={error}
      loading={loading}
      refreshing={refreshing}
      onRefresh={onRefresh}
      period={period}
      onPeriodChange={setPeriod}
      activeKey={activeNavKey(pathname) ?? 'dashboard'}
      onNavigate={onNavigate}
      onSignOut={onSignOut}
    />
  );
}
