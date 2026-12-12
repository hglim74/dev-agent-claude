import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

// 선택한 프로젝트(slug). 3절: 선택하면 spec·릴리즈·로그·설정 메뉴가 그 프로젝트를 가리킨다.
// 화면 선택 상태일 뿐 비밀이 아니므로 localStorage에 둔다.

export const PROJECT_KEY = 'devserver.project';

interface Ctx {
  slug: string | null;
  select: (slug: string | null) => void;
}
const C = createContext<Ctx>({ slug: null, select: () => undefined });

export function useProjectSelection(): Ctx {
  return useContext(C);
}

function readStored(): string | null {
  try {
    return globalThis.localStorage?.getItem(PROJECT_KEY) ?? null;
  } catch {
    return null;
  }
}

export function ProjectSelectionProvider(props: { children: ReactNode }): ReactNode {
  const [slug, setSlug] = useState<string | null>(readStored);
  const select = useCallback((s: string | null) => {
    setSlug(s);
    try {
      if (s) globalThis.localStorage?.setItem(PROJECT_KEY, s);
      else globalThis.localStorage?.removeItem(PROJECT_KEY);
    } catch {
      /* 저장 불가 환경은 메모리 상태만 쓴다 */
    }
  }, []);
  const value = useMemo(() => ({ slug, select }), [slug, select]);
  return <C.Provider value={value}>{props.children}</C.Provider>;
}
