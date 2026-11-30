// Identificador que genera el panel para cada registro nuevo: permite reintentar un envío sin duplicarlo.
function claveCliente(data, ErrorServicio) {
  const clave = data?.clave_cliente;
  if (clave === undefined || clave === null || clave === "") return null;
  if (typeof clave !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(clave)) {
    throw new ErrorServicio("Identificador de envío inválido.");
  }
  return clave.toLowerCase();
}

module.exports = { claveCliente };
