import { cleanupSetup } from "../../../tests/support/cleanup.js";

// 스크린샷을 볼 수 있게 끝난 뒤에는 남겨 두고, 다음 실행의 시작 때 지운다(한 번에 수백 MB 가 쌓인다)
export default cleanupSetup(".desktop-tmp", { keepAfter: true });
