import { RegistryContext } from '@effect/atom-react'
import { useContext, useMemo } from 'react'
import type { FileAction } from '../../main/index.ts'
import type { Place } from '../../shared/domain.ts'
import { errorAtom, useCall } from '../call.ts'
import { openFile } from '../openFile.ts'
import { showPanelAtom } from '../ui.ts'
import {
  type Against,
  browsingAtom,
  choosingAtom,
  comparedAtom,
  folderAtom,
  goToAtom,
  inHalf,
  tabsAtom,
} from './state.ts'
import { nameOf, showBeside, sideOf } from './tabs.ts'

/** What can be done with a file, wherever it is listed. */
export const useFileActions = (place: Place) => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  return useMemo(() => {
    const folder = () => registry.get(folderAtom(place))
    const openBeside = (path: string) => {
      registry.update(tabsAtom(folder()), (tabs) => showBeside(tabs, path))
      registry.set(browsingAtom, false)
      registry.set(showPanelAtom, 'files')
      registry.set(goToAtom, { file: `${folder()}/${path}`, line: undefined, column: undefined })
    }
    const compare = (path: string, against: Against) => {
      openFile(place, path)
      const side = sideOf(registry.get(tabsAtom(folder())))
      registry.set(comparedAtom(inHalf(side, `${folder()}/${path}`)), against)
    }
    const compareWithFile = (path: string) =>
      registry.set(choosingAtom, {
        title: `Compare ${nameOf(path)} with`,
        choose: (other) => compare(path, { _tag: 'File', path: other }),
      })
    const compareWithClipboard = async (path: string) => {
      const text = await window.bridge.readClipboard()
      if (text === '') registry.set(errorAtom, 'There is no text on the clipboard.')
      else compare(path, { _tag: 'Clipboard', text })
    }
    const compareWithBase = (path: string) => compare(path, { _tag: 'OnBase', path })
    return {
      openBeside,
      compare,
      compareWithFile,
      compareWithClipboard,
      compareWithBase,
      /** Does what was chosen in a file's menu, if it is one of those that are the same everywhere. */
      run: (action: FileAction | null, path: string) => {
        switch (action) {
          case 'openBeside':
            return openBeside(path)
          case 'compareFile':
            return compareWithFile(path)
          case 'compareClipboard':
            return void compareWithClipboard(path)
          case 'compareBase':
            return compareWithBase(path)
          case 'reveal':
            return void call((client) => client('RevealFile', { place, path }))
          case 'copyPath':
            return void window.bridge.copy(path)
        }
      },
    }
  }, [registry, call, place])
}
