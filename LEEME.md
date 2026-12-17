# Checador QR: registro electrónico de jornada

Aplicación web para llevar el registro electrónico de la jornada que exige el **art. 132, fracción XXXIV de la Ley Federal del Trabajo**, diseñada a partir de las [Disposiciones de la STPS publicadas en el DOF el 16 de diciembre de 2026](https://dof.gob.mx/nota_detalle_popup.php?codigo=5807804).

> **Aviso:** esta herramienta ayuda a cumplir, pero no está certificada por la STPS ni sustituye la asesoría legal. Parte de la obligación depende de la empresa (vea "Lo que le toca a la empresa").

## Desde cuándo aplica

Las Disposiciones entran en vigor el 1 de enero de 2027. El plazo para implementar el registro depende del tamaño:

| Personas trabajadoras | Fecha |
|---|---|
| 251 o más | 1 de mayo de 2027 |
| 51 a 250 | 1 de enero de 2029 |
| 11 a 50 | 1 de enero de 2030 |
| 1 a 10 | Exceptuadas (disposición Quinta, que incluye otras excepciones) |

## Cómo funciona

1. **Kiosco:** en la entrada del centro de trabajo se pone una tableta, monitor o computadora con la pantalla del kiosco. Muestra un **código QR que cambia cada 30 segundos** y la hora oficial del servidor.
2. **Celular de la persona trabajadora:** escanea el QR con la cámara (no hay que instalar nada). La primera vez ingresa su **número de empleado y NIP temporal**, cambia el NIP por uno que solo conoce esa persona, y el celular queda vinculado. Después, la app le ofrece solo lo que corresponde en ese momento: **entrada**, **inicio de descanso** (comida), **fin de descanso** o **salida**.
3. **Comprobante:** en pantalla aparecen la hora registrada, un folio y un sello.
4. **Conformidad semanal:** desde su celular, cada persona revisa sus semanas terminadas y toca **"Estoy de acuerdo"** o escribe una **observación**. La respuesta queda guardada con fecha, sello y celular, y no se puede modificar. Si después se corrige algún registro de esa semana, la conformidad aparece como "cambió después de confirmar" y hay que volver a pedirla.
5. **Administración** (`/admin`): personal en tiempo real (dentro, en descanso, salió), jornadas con descansos y horas efectivas, **horas extra por semana**, registros, correcciones, altas y bajas, kioscos, verificación de integridad y bitácora. Todo se puede exportar a CSV (se abre en Excel).
6. **Reporte imprimible:** en "Horas extra y conformidad" se elige una persona y un periodo y se pulsa "Reporte imprimible". Sale una hoja con sus jornadas, descansos, horas extra, el estado de su conformidad y líneas para firmar, que se puede **guardar como PDF** o imprimir.

7. **Incidencias y aclaraciones:** cada persona reporta desde su celular vacaciones, incapacidades, omisiones, etc., y pide aclaraciones de un registro dentro de los **15 días** siguientes. La administración responde y la respuesta se ve en el celular. Aprobar una aclaración no cambia las horas: hay que agregar o anular el registro.
8. **Teletrabajo:** quien lo tenga habilitado registra desde su celular vinculado, sin QR. Queda marcado como teletrabajo.
9. **Documentos para la autoridad:** PDF, CSV y JSON con folio. En la misma pestaña se comprueba si un archivo es auténtico.

## Si se cae el internet, la luz o el sistema

- **Celular sin conexión:** si la persona ya había abierto la página antes, puede abrir la misma dirección (`/r`) sin conexión y guardar su registro. Se envía al volver a abrir la página con conexión, con su hora original, y queda marcado como "Registro alternativo". Se aceptan hasta 7 días de antigüedad.
- **Hoja en papel:** en Registros → "Hoja para contingencias" se imprime un formato. Téngalo impreso de antemano. Después se captura con "Agregar registro faltante" y la casilla "Viene de un registro alternativo". Conserve la hoja como evidencia.

La hora de un registro sin conexión viene del reloj del celular: si este está adelantado o atrasado se corrige al enviarlo, pero alguien podría cambiarlo a propósito. Por eso conviene revisar esos registros.

## Horas extra

- La jornada semanal máxima sigue el calendario de la reforma: **48 h (2026), 46 (2027), 44 (2028), 42 (2029) y 40 (2030 en adelante)**.
- A cada persona se le puede fijar una jornada pactada menor (campo "Jornada semanal" en Empleados).
- Horas extra = horas efectivas de la semana (lunes a domingo, sin contar los descansos) − jornada semanal.
- Las primeras **9 h extra** de la semana se marcan **al doble** y el excedente **al triple** (art. 68 LFT).
- Ambos valores se pueden cambiar con las variables `JORNADA_SEMANAL` y `HORAS_EXTRA_DOBLES` si la regulación cambia (la reforma prevé aumentar gradualmente el tope de horas extra).
- **El cálculo es informativo.** No considera jornadas nocturnas o mixtas (máximo diario de 7 y 7.5 h) ni acuerdos particulares: verifíquelo con su contador.

**Sobre los descansos:** la app los descuenta de las horas efectivas. Si la persona no puede salir del centro de trabajo durante su descanso, la ley lo cuenta como tiempo trabajado (art. 64 LFT). En ese caso, no le pida registrar el descanso.

## Cómo cubre las Disposiciones de la STPS

| Disposición | Cómo se atiende |
|---|---|
| Cuarta, I: fecha, inicio, fin, horas ordinarias y extraordinarias, incidencias, descansos | Todo aparece en el documento. Las horas son ordinarias hasta agotar la jornada semanal; lo que sigue es extraordinario |
| Cuarta, II: nombre o razón social y RFC o registro patronal | Pestaña "Empresa y respaldos". Sin RFC o registro patronal no se genera el documento |
| Cuarta, III: nombre, CURP y puesto | Obligatorios al dar de alta. Si falta la CURP de alguien dado de alta antes, la lista lo señala |
| Sexta: consulta y aclaración en 15 días | Historial e "Incidencias y aclaraciones" en el celular |
| Séptima: identificación individual, fecha y hora automáticas | Celular vinculado con NIP propio y hora del servidor |
| Séptima: inalterabilidad y trazabilidad | No se puede editar ni borrar: solo agregar o anular, con motivo y autor. Sellos SHA-256 encadenados y bitácora |
| Séptima: exportar JSON o CSV, y PDF | Pestaña "Documentos para la autoridad" |
| Séptima: registro alternativo | Celular sin conexión y hoja en papel |
| Séptima y Octava: respaldo y conservación | Respaldo diario automático (se guardan 30). La app no borra registros, ni al dar de baja a una persona |
| Novena: autenticidad, integridad, confidencialidad, no repudio | Folio y huella de cada documento, cadena de sellos, acceso con sesión y NIP que solo conoce cada persona |
| Décima: biométricos | No se usan |
| Décima Primera: jornada híbrida | Registro de teletrabajo por persona |

Los sellos detectan cambios hechos directamente en la base de datos, pero no son una firma electrónica avanzada (e.firma) ni un sello de tiempo de un tercero.

**Controles contra el registro desde fuera del centro de trabajo:** el QR cambia cada 30 s, cada escaneo da un pase que dura 5 minutos y sirve una sola vez, solo puede haber un celular activo por persona, y se bloquean los registros duplicados.

## Instalación

Requisito: **Node.js 22.13 o más nuevo** (se recomienda 24 LTS). No usa librerías externas, así que no hace falta `npm install`.

```powershell
node server.js
```

Abra `http://localhost:3000/admin`. Usuario inicial: **admin**. La contraseña se genera al azar y aparece en la ventana del servidor en el primer arranque (o es la de `ADMIN_PASSWORD`). Cámbiela en la pestaña "Cuenta".

### Variables de entorno (opcionales)

| Variable | Default | Uso |
|---|---|---|
| `PORT` | 3000 | Puerto |
| `EMPRESA` / `EMPRESA_RFC` / `REGISTRO_PATRONAL` | Mi Empresa S.A. de C.V. / vacío / vacío | Datos iniciales de la empresa; lo que se guarde en el panel tiene prioridad |
| `TZ_EMPRESA` | America/Mexico_City | Zona horaria (p. ej. `America/Tijuana`, `America/Cancun`) |
| `ADMIN_USER` / `ADMIN_PASSWORD` | admin / al azar | Administrador inicial (solo se usa en el primer arranque) |
| `DB_PATH` | ./datos/checador.db | Ubicación de la base de datos |
| `JORNADA_SEMANAL` | según el año (48→40) | Fija una jornada semanal máxima distinta al calendario legal |
| `HORAS_EXTRA_DOBLES` | 9 | Horas extra por semana que se pagan al doble |

### Puesta en producción

Para que los celulares entren desde su propia red, el servidor tiene que estar en internet con **HTTPS**. Opciones:
- Un VPS (DigitalOcean, AWS Lightsail, etc.) con Caddy o Nginx como proxy HTTPS.
- Render, Railway o Fly.io con **disco persistente** montado en la carpeta `datos/`.
- Un servidor en la oficina publicado con Cloudflare Tunnel.

Si el servidor está detrás de un proxy, este debe enviar `X-Forwarded-Proto: https`.

**Respaldos:** el sistema guarda uno al día en `datos/respaldos/`, pero están en el mismo servidor. Descargue uno con frecuencia desde "Empresa y respaldos" y guárdelo en otro lugar seguro (contiene datos personales). Para restaurar: detenga el servidor, ponga el archivo como `datos/checador.db`, borre `checador.db-wal` y `checador.db-shm`, y arranque.

**Conservación:** las Disposiciones piden guardar al menos el último año y hasta un año después de terminar la relación laboral. La lista de empleados muestra la fecha de baja.

## Primeros pasos

1. Entre a `/admin`, cambie la contraseña y capture los datos de la empresa en "Empresa y respaldos".
2. En **Kioscos**, cree uno (por ejemplo "Entrada principal") y abra su enlace en la tableta de la entrada (botón "Pantalla completa").
3. En **Empleados**, dé de alta a cada persona con su CURP, su puesto y un NIP temporal y entréguele su número y NIP en privado.
4. Listo: cada persona escanea el QR al llegar y al salir.

## Lo que le toca a la empresa

- Adecuar contratos o reglamento interior y capacitar al personal para registrar, reportar incidencias y consultar (Décima Primera).
- Responder las aclaraciones y revisar los registros alternativos.
- Entregar el documento cuando la autoridad lo requiera (Tercera).
- Usar un servidor con **disco permanente**. En un plan gratuito que borra los datos no se cumple la conservación.

- **Firme un acuerdo con el personal** (o inclúyalo en el contrato o en el reglamento interior de trabajo) sobre el uso de este sistema. La reforma da valor probatorio pleno al registro cuando fue acordado por ambas partes.
- **Aviso de privacidad:** el sistema guarda datos personales (nombre, RFC, CURP, IP y ubicación opcional). Actualice su aviso de privacidad conforme a la LFPDPPP.
- Pida a su abogado laboral que revise la implementación antes de usarla como registro oficial.

## Estructura

```
server.js            Servidor, API y base de datos (Node.js, sin dependencias)
pdf.js               Generador de PDF
public/sw.js         Permite abrir la pantalla del celular sin conexión
public/contingencia.html  Hoja en papel para contingencias
public/kiosco.html   Pantalla con QR rotativo
public/registro.html Pantalla del celular
public/admin.html    Panel de administración
public/estilos.css   Estilos
datos/               Base de datos (se crea sola, NO se debe borrar)
```

El kiosco carga la librería para dibujar el QR desde `cdn.jsdelivr.net`, así que la tableta necesita internet.
