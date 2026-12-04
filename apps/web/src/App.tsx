import { CONTRACT_VERSION } from '@track/shared';
import { useMemo } from 'react';

import { readConfig } from './config';
import { LiveMap } from './LiveMap';

// M1: one live map of the demo race (#12). Race page, runner search and follow arrive in M2.
export function App() {
  const config = useMemo(() => readConfig(import.meta.env), []);
  if (typeof config === 'string') {
    return (
      <main className="placeholder">
        <h1>Track</h1>
        <p>{config}</p>
        <p className="meta">Spectator app · contract v{CONTRACT_VERSION}</p>
      </main>
    );
  }
  return <LiveMap config={config} />;
}
