import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const jsDir = fileURLToPath(new URL('..', import.meta.url));
const root = path.resolve(jsDir, '../../..');
const inputs = [
  {
    name: 'rendezvous',
    protoDir: path.join(root, 'libs/hbb_common/protos'),
  },
  { name: 'message', protoDir: path.join(root, 'libs/base/protos') },
];

for (const { name, protoDir } of inputs) {
  execFileSync(
    'protoc',
    [
      `--plugin=protoc-gen-ts_proto=${path.join(
        jsDir,
        'node_modules/.bin/protoc-gen-ts_proto'
      )}`,
      '--ts_proto_opt=esModuleInterop=true',
      '--ts_proto_opt=snakeToCamel=false',
      '--ts_proto_opt=outputIndex=false',
      `-I${protoDir}`,
      `--ts_proto_out=${path.join(jsDir, 'src')}`,
      path.join(protoDir, `${name}.proto`),
    ],
    { stdio: 'inherit' }
  );
}
