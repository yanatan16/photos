import { HashRouter, Routes, Route } from 'react-router-dom';
import Layout from './components/Layout';
import AlbumGrid from './components/AlbumGrid';
import Home from './components/Home';
import CameraGrid from './components/CameraGrid';
import CameraPhotos from './components/CameraPhotos';
import PhotoGallery from './components/PhotoGallery';
import FavoritesGallery from './components/FavoritesGallery';
import LoadStatus from './components/LoadStatus';
import { usePhotos } from './data/usePhotos';

const App = () => {
  const { status, data, retry } = usePhotos();

  // Routes wait for the list, so a direct album link is not "not found" while loading.
  if (status !== 'ready') return <LoadStatus status={status} onRetry={retry} />;

  const { albums, favorites } = data;

  return (
    <HashRouter>
      <div className="app">
        <Routes>
          <Route element={<Layout />}>
            <Route path="/" element={<Home albums={albums} favorites={favorites} />} />
            <Route path="/albums" element={<AlbumGrid albums={albums} />} />
            <Route path="/favorites" element={<FavoritesGallery favorites={favorites} />} />
            <Route path="/camera" element={<CameraGrid albums={albums} />} />
            <Route path="/camera/:cameraSlug" element={<CameraPhotos albums={albums} />} />
          </Route>
          <Route path="/album/:albumId" element={<PhotoGallery albums={albums} />} />
        </Routes>
      </div>
    </HashRouter>
  );
};

export default App;
