// Plain CommonJS so that old versions of Node can still run it and print something useful.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18) || (major === 23)) {
  console.error('Worklog needs Node 22.18 or later (24 is a good choice). This is ' + process.version + '.');
  process.exit(1);
}
