const net = require('net');

function createProxy(port) {
  const server = net.createServer((socket) => {
    const target = net.connect(8081, '::1');
    socket.pipe(target).pipe(socket);
    target.on('error', () => socket.destroy());
    socket.on('error', () => target.destroy());
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`Metro IPv4 Proxy active: 127.0.0.1:${port} -> [::1]:8081`);
  });
}

createProxy(8081);
createProxy(8082);
