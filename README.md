# Diff Definition for VS Code

diff를 보다가 **`F12`(정의로 이동)** 나 **`Shift+F12`(참조 찾기)** 를 누르면, 이동한 파일도 일반 파일이 아니라 **같은 기준의 diff**로 여는 확장입니다.

VS Code는 이동할 곳이 다른 파일에 있으면 diff를 벗어나 일반 편집기로 엽니다. commit끼리 비교한 화면에서는 언어 서버가 동작하지 않아 정의나 참조를 찾을 수도 없습니다. 이 확장은 두 경우를 모두 처리합니다.

## 동작

1. 지금 보는 diff의 왼쪽과 오른쪽이 어느 commit인지 읽습니다.
2. 커서가 있는 줄을 디스크의 파일에서 찾아 언어 서버에 정의나 참조 위치를 묻습니다.
3. 결과가 여러 개면 VS Code 기본 참조 창(peek)을 띄웁니다. 주변 코드를 보면서 고를 수 있습니다.
4. `Enter`나 더블클릭으로 고른 파일을 1번과 같은 기준의 diff로 엽니다.

| 이동할 곳 | 결과 |
| --- | --- |
| 변경된 다른 파일 | 같은 기준의 diff로 열고 커서를 그 위치에 놓음 |
| 같은 파일 | 지금 diff 안에서 이동 |
| 변경 없는 파일, 새로 추가된 파일, 이름이 바뀐 파일 | 일반 편집기로 열림 |

뒤로 가기(`Go Back`)를 누르면 보던 diff로 돌아옵니다. diff가 아닌 화면의 `F12`와 `Shift+F12`는 그대로입니다.

## 지원하는 diff

| 화면 | 상태 |
| --- | --- |
| GitLens 비교 (commit ↔ working tree, commit ↔ commit) | 실제 GitLens로 테스트 |
| Git diff (`git:`) | 테스트 |
| GitHub Pull Requests 확장, checkout한 PR | 같은 형식의 URI로만 테스트. 실제 PR은 미확인 |
| GitHub Pull Requests 확장, checkout하지 않은 PR | 지원하지 않음 |

테스트는 TypeScript 파일로 합니다. 정의 찾기는 설치된 언어 확장에 맡기므로 다른 언어도 동작할 것으로 예상하지만 확인하지 않았습니다.

## 설치

[Releases](https://github.com/Leewonchan14/diff-definition-vscode/releases)에서 VSIX를 받아 설치합니다.

```sh
code --install-extension diff-definition-vscode-0.1.2.vsix
```

프로필을 쓴다면 `--profile <이름>`을 붙입니다.

## 명령

| 명령 | 기본 키 | 조건 |
| --- | --- | --- |
| `diffDefinition.go` | `F12` | `isInDiffEditor && editorTextFocus` |
| `diffDefinition.references` | `Shift+F12` | `isInDiffEditor && editorTextFocus` |

## 제한

- `Cmd/Ctrl+클릭`과 hover는 바뀌지 않습니다.
- commit끼리 비교한 화면에서는 정의와 참조를 **현재 디스크의 파일**에서 찾습니다. 지금 코드에 없는 줄에서는 동작하지 않습니다.
- 참조 창에서 고른 파일은 VS Code가 일반 편집기로 연 직후 diff로 바뀌므로, 일반 편집기가 잠깐 보일 수 있습니다.
- 참조 창의 미리보기는 diff가 아니라 현재 작업 파일의 코드입니다.
- 참조 창에서 옆으로 열기를 쓰면 일반 편집기로 열립니다.
- GitLens와 GitHub Pull Requests 확장의 내부 URI 형식을 읽으므로, 그 확장이 형식을 바꾸면 VS Code 기본 동작으로 돌아갑니다.

## 개발

```sh
npm install
npm run typecheck
npm test               # 실제 VS Code와 GitLens에 키 입력을 보내는 통합 테스트
npm run package:vsix
```

`npm test`는 VS Code를 내려받습니다. 설치된 VS Code를 쓰려면 `VSCODE_EXECUTABLE`에 실행 파일 경로를 지정합니다.

## 라이선스

MIT
