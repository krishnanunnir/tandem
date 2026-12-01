import { useCallback, useEffect, useRef, useState } from "react";
import { call } from "../transport";

/** Load a method's result, with its error and loading state. */
export function useCall<T>(method: string, params: object = {}, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const p = useRef(params);
  p.current = params;
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const r = await call<T>(method, p.current);
      setData(r);
      setError(null);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    }
    setLoading(false);
  }, [method]);
  useEffect(() => {
    reload();
  }, [reload, ...deps]);
  return { data, setData, error, loading, reload };
}
