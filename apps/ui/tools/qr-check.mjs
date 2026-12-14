/* Проверка картинки QR без браузера: собираем её нашей же сборкой и печатаем
   наружу. Внешняя проверка сверяет клетки с эталоном и считывает адрес. */
import { qrSvg } from '../src/lib/qr.js';
const url = process.argv[2] || 'https://ai.konstant.tech/f/AbC123xyzQ';
process.stdout.write(qrSvg(url));
