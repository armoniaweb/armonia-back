const express=require('express');
const {MAX_PDF}=require('../services/recursosService');
const router=express.Router();
const c=require('../controllers/recursosController');
const {authenticate}=require('../middleware/loginMiddleware');
router.use(authenticate);
router.get('/',c.listar);router.get('/categorias',c.categorias);router.get('/:id',c.obtener);
// «/pdf» va antes de «/:id». Recibe el archivo binario.
router.post('/pdf',express.raw({type:'application/pdf',limit:MAX_PDF}),c.subirPdf);
router.post('/',c.crear);router.put('/:id',c.actualizar);router.delete('/:id',c.eliminar);
module.exports=router;