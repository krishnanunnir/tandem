import { useCallback, useEffect, useRef, useState } from "react";
import { call, isUnavailable } from "../transport";

/** Load a method's result; tracks "not available in this backend" separately from errors. */
export function useCall<T>(method: string, params: object = {}, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const p = useRef(params);
  p.current = params;
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const r = await call<T>(method, p.current);
      setData(r);
      setError(null);
      setUnavailable(false);
    } catch (e: any) {
      if (isUnavailable(e)) setUnavailable(true);
      else setError(e?.message ?? String(e));
    }
    setLoading(false);
  }, [method]);
  useEffect(() => {
    reload();
  }, [reload, ...deps]);
  return { data, setData, error, unavailable, loading, reload };
}
