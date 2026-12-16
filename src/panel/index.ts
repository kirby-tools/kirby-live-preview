import Field from './components/Field.vue'
import { icons } from './config/icons'
import 'virtual:uno.css'

window.panel.plugin('johannschopplich/live-preview', {
  fields: {
    preview: Field,
  },
  icons,
})
