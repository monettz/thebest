import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { LocationCode } from '@shared/constants';
import { invalidate } from '@/mock/sync';

const KEY = 'tb.location';
/** Screens that exist in both locations keep whichever one the user last chose. */
const SHARED_PATHS = ['/products', '/reports', '/stock-in', '/store/stock-take'];

function stored(): LocationCode {
  try {
    return localStorage.getItem(KEY) === 'STORE' ? 'STORE' : 'SHOP';
  } catch {
    return 'SHOP';
  }
}

export function useLocationCode() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [chosen, setChosen] = useState<LocationCode>(stored);

  const fromPath: LocationCode | null = SHARED_PATHS.includes(pathname)
    ? null
    : pathname.startsWith('/store')
      ? 'STORE'
      : 'SHOP';
  const code = fromPath ?? chosen;

  // Store and Shop are two places: moving to the other one reloads its data at once,
  // so nobody has to refresh the page to see what changed there.
  const refreshData = useCallback(() => {
    invalidate();
    void qc.invalidateQueries();
  }, [qc]);
  const lastCode = useRef(code);
  useEffect(() => {
    if (lastCode.current === code) return;
    lastCode.current = code;
    refreshData();
  }, [code, refreshData]);

  useEffect(() => {
    if (fromPath && fromPath !== chosen) setChosen(fromPath);
  }, [fromPath, chosen]);

  useEffect(() => {
    try {
      localStorage.setItem(KEY, code);
    } catch {
      /* ignore */
    }
  }, [code]);

  const switchTo = useCallback(
    (next: LocationCode) => {
      setChosen(next);
      if (!SHARED_PATHS.includes(pathname)) navigate(next === 'STORE' ? '/store' : '/');
    },
    [navigate, pathname],
  );

  return { code, switchTo };
}
