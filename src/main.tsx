import { createRoot } from 'react-dom/client'
import '@xyflow/react/dist/style.css'
import './styles.css'
import App from './App'
import { ReviewApp, hasReviewData } from './ui/Review'

// A review copy has the processes baked into the page; otherwise this is the ordinary editor.
createRoot(document.getElementById('root')!).render(hasReviewData() ? <ReviewApp /> : <App />)
