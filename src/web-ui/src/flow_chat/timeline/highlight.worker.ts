import './prismWorkerSetup';
import Prism from 'prismjs';
import 'prismjs/components/prism-css';
import 'prismjs/components/prism-scss';
import 'prismjs/components/prism-less';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-jsx';
import 'prismjs/components/prism-tsx';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-yaml';
import 'prismjs/components/prism-toml';
import 'prismjs/components/prism-ini';
import 'prismjs/components/prism-markdown';
import 'prismjs/components/prism-python';
import 'prismjs/components/prism-rust';
import 'prismjs/components/prism-go';
import 'prismjs/components/prism-c';
import 'prismjs/components/prism-cpp';
import 'prismjs/components/prism-java';
import 'prismjs/components/prism-csharp';
import 'prismjs/components/prism-sql';
import 'prismjs/components/prism-bash';
import 'prismjs/components/prism-powershell';
import 'prismjs/components/prism-docker';
import 'prismjs/components/prism-diff';
import 'prismjs/components/prism-graphql';
import { splitTokensByNewlines } from '../components/inlineDiffTokens';

self.onmessage = (event: MessageEvent<{ id: number; content: string; language: string }>) => {
  const { id, content, language } = event.data;
  try {
    const grammar = Prism.languages[language];
    const lines = grammar ? splitTokensByNewlines(Prism.tokenize(content, grammar)) : content.split('\n').map(line => [line]);
    self.postMessage({ id, lines });
  } catch {
    self.postMessage({ id, lines: content.split('\n').map(line => [line]) });
  }
};
