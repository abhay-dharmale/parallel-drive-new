import app from './app';

const PORT = parseInt(process.env.PORT || '3000', 10);

app.listen(PORT, () => {
  console.log(`✅ Parallel Drive backend running on port ${PORT}`);
});
